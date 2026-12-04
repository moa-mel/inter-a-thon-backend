
import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import { PrismaService } from '../prisma/prisma.service';
import { SieService } from '../sie/sie.service';

type ParsedAllocation = {
  recipientLabel: string;
  amountDollars: number;
  percentage: number;
  isRemainder: boolean;
  explanation: string;
};

type ParsedInstruction = {
  totalDollars: number;
  allocations: ParsedAllocation[];
  notes: string;
};

@Injectable()
export class AgentService {
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  // Three retries means a maximum of four Gemini attempts.
  private readonly maxRetries = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sie: SieService,
    config: ConfigService,
  ) {
    const key = config.get<string>('GEMINI_API_KEY');

    if (!key) {
      throw new Error('GEMINI_API_KEY is required');
    }

    this.ai = new GoogleGenAI({ apiKey: key });
    this.model = config.get<string>(
      'GEMINI_MODEL',
      'gemini-2.5-flash',
    );
  }

  /**
   * Wait before retrying a failed Gemini request.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Check whether the Gemini error is temporary and worth retrying.
   */
  private isRetryableError(error: unknown): boolean {
    const err = error as any;

    const status = Number(
      err?.status ??
      err?.code ??
      err?.error?.code,
    );

    if ([429, 500, 502, 503, 504].includes(status)) {
      return true;
    }

    const message = String(err?.message ?? '');

    return (
      /\b503\b/.test(message) ||
      /\b429\b/.test(message) ||
      /UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(
        message,
      )
    );
  }

  /**
   * Call Gemini with exponential backoff.
   *
   * Delays:
   * Attempt 1: immediately
   * Attempt 2: after 1 second
   * Attempt 3: after 2 seconds
   * Attempt 4: after 4 seconds
   */
  private async generateWithRetry<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        const retryable = this.isRetryableError(error);

        if (!retryable || attempt === this.maxRetries) {
          throw error;
        }

        const delay = 1000 * Math.pow(2, attempt);

        console.warn(
          `Gemini request failed. Retrying in ${delay}ms. ` +
          `Attempt ${attempt + 1}/${this.maxRetries}.`,
        );

        await this.sleep(delay);
      }
    }

    throw new ServiceUnavailableException(
      'Gemini AI service is temporarily unavailable.',
    );
  }

  /**
   * Ask Gemini to interpret the payment instruction.
   */
  private async interpretInstruction(
    instruction: string,
  ): Promise<ParsedInstruction> {
    const prompt = `
You are SplitFlow AI, a payment distribution assistant.

The business uses US Dollars (USD).

Rules:
- Interpret all monetary amounts as USD unless another currency is explicitly specified.
- Use cents for internal monetary calculations.
- Never assume an amount is in Nigerian Naira.
- Ensure all allocations add up exactly to the total payment amount.
- Return monetary amounts with two decimal places.
`;

    const response = await this.generateWithRetry(() =>
      this.ai.models.generateContent({
        model: this.model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseJsonSchema: {
            type: 'object',
            properties: {
              totalDollars: {
  type: 'number',
},
              allocations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    recipientLabel: {
                      type: 'string',
                    },
                    amountDollars: {
                      type: 'number',
                    },
                    percentage: {
                      type: 'number',
                    },
                    isRemainder: {
                      type: 'boolean',
                    },
                    explanation: {
                      type: 'string',
                    },
                  },
                  required: [
                    'recipientLabel',
                    'amountDollars',
                    'percentage',
                    'isRemainder',
                    'explanation',
                  ],
                },
              },
              notes: {
                type: 'string',
              },
            },
            required: [
              'totalDollars',
              'allocations',
              'notes',
            ],
          },
        },
      }),
    );

    if (!response.text) {
      throw new Error('Gemini returned an empty response.');
    }

    return JSON.parse(response.text) as ParsedInstruction;
  }

  /**
   * Create a payment draft from a natural-language instruction.
   */
  async createDraft(
    businessId: string,
    instruction: string,
  ) {
    let parsed: ParsedInstruction;

    // Only the Gemini interpretation is retried.
    // Database writes happen later, so retries cannot create duplicate drafts.
    try {
      parsed = await this.interpretInstruction(instruction);
    } catch (error) {
      console.error('Gemini instruction interpretation failed:', error);

      throw new ServiceUnavailableException(
        'Our AI service is temporarily busy. Please try again shortly.',
      );
    }

    // Validate Gemini's response.
    if (
      !Number.isFinite(parsed.totalDollars) ||
      parsed.totalDollars <= 0 ||
      !Array.isArray(parsed.allocations) ||
      parsed.allocations.length === 0
    ) {
      throw new BadRequestException(
        'The instruction is missing a valid total or allocations.',
      );
    }

    const totalCents = BigInt(
      Math.round(parsed.totalDollars * 100),
    );

    // Load recipients and active business rules.
    const [recipients, rules] = await Promise.all([
      this.prisma.recipient.findMany({
        where: { businessId },
      }),
      this.prisma.businessRule.findMany({
        where: {
          businessId,
          active: true,
        },
      }),
    ]);

    const lines: Array<{
      recipientId: string;
      amountCents: bigint;
      explanation: string;
    }> = [];

    const unresolved: string[] = [];
    const usedRecipientIds = new Set<string>();

    let allocated = 0n;
    let remainderAt = -1;

    // Resolve recipients and calculate their allocations.
    for (const item of parsed.allocations) {
      const label = String(
        item.recipientLabel ?? '',
      ).trim();

      if (!label) {
        unresolved.push(
          'An allocation has no recipient name.',
        );
        continue;
      }

      // First attempt an exact name or alias match.
      const exact = recipients.find((recipient) =>
        recipient.name.toLowerCase() === label.toLowerCase() ||
        recipient.aliases.some(
          (alias) => alias.toLowerCase() === label.toLowerCase(),
        ),
      );

      // Use SIE to rank recipients.
      const ranked = await this.sie.rerank(
        label,
        recipients.map((recipient) => ({
          id: recipient.id,
          name: recipient.name,
          aliases: recipient.aliases,
          description: recipient.description,
        })),
      );

      const best = ranked[0];

      const chosen =
        exact ??
        (
          best && best.score >= 0.8
            ? recipients.find(
              (recipient) => recipient.id === best.id,
            )
            : undefined
        );

      if (!chosen) {
        unresolved.push(
          `Please confirm which recipient "${label}" refers to. ` +
          `Suggestions: ${ranked
            .slice(0, 3)
            .map((item) => item.name)
            .join(', ') || 'none'
          }.`,
        );

        continue;
      }

      // Prevent duplicate recipient allocations.
      if (usedRecipientIds.has(chosen.id)) {
        unresolved.push(
          `"${chosen.name}" appears more than once. ` +
          'Combine or clarify the allocations.',
        );

        continue;
      }

      usedRecipientIds.add(chosen.id);

      let amount = 0n;

      if (item.isRemainder) {
        if (remainderAt !== -1) {
          unresolved.push(
            'Only one remaining-balance allocation is allowed.',
          );
          continue;
        }

        remainderAt = lines.length;
      } else if (
        Number.isFinite(item.amountDollars) &&
        item.amountDollars > 0
      ) {
        amount = BigInt(
          Math.round(item.amountDollars * 100),
        );
      } else if (
        Number.isFinite(item.percentage) &&
        item.percentage > 0 &&
        item.percentage <= 100
      ) {
        amount =
          (
            totalCents *
            BigInt(Math.round(item.percentage * 100))
          ) / 10000n;
      } else {
        unresolved.push(
          `No valid amount or percentage was specified for ${chosen.name}.`,
        );

        continue;
      }

      if (!item.isRemainder) {
        allocated += amount;
      }

      lines.push({
        recipientId: chosen.id,
        amountCents: amount,
        explanation: item.explanation ?? '',
      });
    }

    // Calculate the remaining balance.
    if (
      remainderAt >= 0 &&
      lines[remainderAt]
    ) {
      lines[remainderAt].amountCents =
        totalCents - allocated;
    }

    // Validate the final allocation total.
    const sum = lines.reduce(
      (total, line) => total + line.amountCents,
      0n,
    );

    if (sum !== totalCents) {
      unresolved.push(
        `Allocations total $${(
          Number(sum) / 100
        ).toLocaleString()} but the payment total is $${parsed.totalDollars.toLocaleString()}.`,
      );
    }

    if (
      lines.some((line) => line.amountCents <= 0n)
    ) {
      unresolved.push(
        'Every recipient allocation must be greater than zero.',
      );
    }

    // Validate recipient bank details.
    const selected = recipients.filter(
      (recipient) => usedRecipientIds.has(recipient.id),
    );

    for (const recipient of selected) {
      if (
        !recipient.accountName ||
        !recipient.bankName ||
        !recipient.accountNumber
      ) {
        unresolved.push(
          `Missing bank/payment details for ${recipient.name}. ` +
          'Add the recipient details before approval.',
        );
      }
    }

    // Surface business rules for owner review.
    const ruleNotes = rules.map(
      (rule) => `${rule.name}: ${rule.description}`,
    );

    const clarification = [
      ...unresolved,
      ...(ruleNotes.length
        ? [
          `Review business rules: ${ruleNotes.join(' | ')}`,
        ]
        : []),
    ];

    const status = unresolved.length
      ? 'NEEDS_CLARIFICATION'
      : 'PENDING_APPROVAL';

    // Create the draft only once, after interpretation and validation.
    return this.prisma.paymentDraft.create({
      data: {
        businessId,
        totalCents,
        status,
        agentNotes: parsed.notes,
        clarification: clarification.length
          ? clarification.join('\n')
          : null,
        lines: {
          create: lines,
        },
      },
      include: {
        lines: {
          include: {
            recipient: true,
          },
        },
      },
    });
  }
}
