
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

type ResolvedAllocation = {
  recipientId: string;
  recipientName: string;
  amountDollars: number;
  percentage: number;
  isRemainder: boolean;
  explanation: string;
};

@Injectable()
export class AgentService {
  private readonly ai: GoogleGenAI;
  private readonly model: string;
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

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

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
          `Retry ${attempt + 1} of ${this.maxRetries}.`,
        );

        await this.sleep(delay);
      }
    }

    throw new ServiceUnavailableException(
      'Gemini AI service is temporarily unavailable.',
    );
  }

  /**
   * Gemini extracts the user's intent.
   * The actual allocation calculations happen in this backend.
   */
  private async interpretInstruction(
    instruction: string,
  ): Promise<ParsedInstruction> {
    const prompt = `
You are SplitFlow AI, an assistant that interprets payment distribution instructions.

The business uses US Dollars (USD).

USER PAYMENT INSTRUCTION:
"${instruction}"

Extract the payment instruction into structured JSON.

Important rules:

1. Extract the exact total payment amount.
2. Extract every recipient mentioned by the user.
3. For a fixed amount, populate amountDollars.
4. For a percentage allocation, populate percentage.
5. For an allocation described as "the rest", "remaining balance",
   or "whatever is left", set isRemainder to true.
6. Do not invent recipients, amounts, percentages, or payment rules.
7. Do not calculate the final allocation amounts yourself.
8. For fields that do not apply, use 0.
9. Monetary values must be in USD, not Nigerian Naira.
10. Preserve the recipient names exactly as the user provided them.
11. If the user does not provide enough information, explain this in notes.
12. Percentages are percentages of the remaining balance after fixed
    amount allocations. The backend will calculate the amounts.
13. Return only valid JSON matching the required schema.

Example:

User instruction:
"I received $500. Pay delivery $20, allocate 40% to my business,
30% to John Partner and the rest to ABC Supplies."

Expected structure:
{
  "totalDollars": 500,
  "allocations": [
    {
      "recipientLabel": "delivery",
      "amountDollars": 20,
      "percentage": 0,
      "isRemainder": false,
      "explanation": "Fixed delivery payment"
    },
    {
      "recipientLabel": "my business",
      "amountDollars": 0,
      "percentage": 40,
      "isRemainder": false,
      "explanation": "40 percent of the remaining balance"
    },
    {
      "recipientLabel": "John Partner",
      "amountDollars": 0,
      "percentage": 30,
      "isRemainder": false,
      "explanation": "30 percent of the remaining balance"
    },
    {
      "recipientLabel": "ABC Supplies",
      "amountDollars": 0,
      "percentage": 0,
      "isRemainder": true,
      "explanation": "Receives the remaining balance"
    }
  ],
  "notes": "Percentages apply after the fixed delivery payment."
}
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

    console.log('Gemini raw response:', response.text);

    const parsed = JSON.parse(response.text) as ParsedInstruction;

    console.log('Gemini parsed instruction:', parsed);

    return parsed;
  }

  /**
   * Convert dollars into integer cents.
   */
  private dollarsToCents(amount: number): bigint {
    return BigInt(Math.round(amount * 100));
  }

  /**
   * Convert a percentage into an amount using integer cents.
   */
  private calculatePercentage(
    balanceCents: bigint,
    percentage: number,
  ): bigint {
    const percentageBasisPoints = BigInt(
      Math.round(percentage * 100),
    );

    return (
      balanceCents * percentageBasisPoints + 5000n
    ) / 10000n;
  }

  /**
   * Resolve a recipient using exact matching first,
   * then use the configured SIE reranking service.
   */
  private async resolveRecipient(
    label: string,
    recipients: any[],
  ) {
    const normalizedLabel = label.toLowerCase().trim();

    const exact = recipients.find((recipient) => {
      const nameMatches =
        recipient.name.toLowerCase() === normalizedLabel;

      const aliasMatches = recipient.aliases.some(
        (alias: string) =>
          alias.toLowerCase() === normalizedLabel,
      );

      return nameMatches || aliasMatches;
    });

    // Exact matches do not need reranking.
    if (exact) {
      return {
        recipient: exact,
        suggestions: [],
      };
    }

    if (recipients.length === 0) {
      return {
        recipient: undefined,
        suggestions: [],
      };
    }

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

    const matchedRecipient =
      best && best.score >= 0.8
        ? recipients.find(
            (recipient) => recipient.id === best.id,
          )
        : undefined;

    return {
      recipient: matchedRecipient,
      suggestions: ranked.slice(0, 3).map(
        (item) => item.name,
      ),
    };
  }

  /**
   * Create a payment draft from a natural-language instruction.
   */
  async createDraft(
    businessId: string,
    instruction: string,
  ) {
    if (!instruction?.trim()) {
      throw new BadRequestException(
        'Please provide a payment instruction.',
      );
    }

    let parsed: ParsedInstruction;

    // Step 1: Interpret the actual user instruction.
    try {
      parsed = await this.interpretInstruction(instruction);
    } catch (error) {
      console.error(
        'Gemini instruction interpretation failed:',
        error,
      );

      throw new ServiceUnavailableException(
        'Our AI service is temporarily busy. Please try again shortly.',
      );
    }

    // Step 2: Validate Gemini's response.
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

    const totalCents = this.dollarsToCents(
      parsed.totalDollars,
    );

    // Step 3: Load recipients and active business rules.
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

    const unresolved: string[] = [];
    const usedRecipientIds = new Set<string>();

    const resolvedAllocations: ResolvedAllocation[] = [];

    let remainderCount = 0;
    let percentageTotal = 0;

    // Step 4: Resolve all recipients.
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

      const result = await this.resolveRecipient(
        label,
        recipients,
      );

      const chosen = result.recipient;

      if (!chosen) {
        unresolved.push(
          `Please confirm which recipient "${label}" refers to. ` +
          `Suggestions: ${result.suggestions.join(', ') || 'none'}.`,
        );
        continue;
      }

      if (usedRecipientIds.has(chosen.id)) {
        unresolved.push(
          `"${chosen.name}" appears more than once. ` +
          'Combine or clarify the allocations.',
        );
        continue;
      }

      usedRecipientIds.add(chosen.id);

      const amountDollars = Number(item.amountDollars ?? 0);
      const percentage = Number(item.percentage ?? 0);
      const isRemainder = Boolean(item.isRemainder);

      if (isRemainder) {
        remainderCount++;
      } else if (
        amountDollars > 0 &&
        percentage > 0
      ) {
        unresolved.push(
          `The allocation for ${chosen.name} has both a fixed amount and a percentage. Please clarify.`,
        );
        continue;
      } else if (
        amountDollars <= 0 &&
        percentage <= 0
      ) {
        unresolved.push(
          `No valid amount or percentage was specified for ${chosen.name}.`,
        );
        continue;
      }

      if (
        percentage < 0 ||
        percentage > 100
      ) {
        unresolved.push(
          `The percentage for ${chosen.name} must be between 0 and 100.`,
        );
        continue;
      }

      if (percentage > 0) {
        percentageTotal += percentage;
      }

      resolvedAllocations.push({
        recipientId: chosen.id,
        recipientName: chosen.name,
        amountDollars,
        percentage,
        isRemainder,
        explanation: item.explanation ?? '',
      });
    }

    // Step 5: Validate remainder configuration.
    if (remainderCount > 1) {
      unresolved.push(
        'Only one remaining-balance allocation is allowed.',
      );
    }

    if (percentageTotal > 100.0001) {
      unresolved.push(
        'The combined allocation percentages cannot exceed 100%.',
      );
    }

    // Step 6: Calculate fixed allocations first.
    const calculatedLines: Array<{
      recipientId: string;
      amountCents: bigint;
      explanation: string;
    }> = [];

    let fixedTotal = 0n;

    const fixedAllocations = resolvedAllocations.filter(
      (item) =>
        !item.isRemainder &&
        item.amountDollars > 0,
    );

    const percentageAllocations = resolvedAllocations.filter(
      (item) =>
        !item.isRemainder &&
        item.percentage > 0,
    );

    const remainderAllocation = resolvedAllocations.find(
      (item) => item.isRemainder,
    );

    for (const item of fixedAllocations) {
      const amountCents = this.dollarsToCents(
        item.amountDollars,
      );

      fixedTotal += amountCents;

      calculatedLines.push({
        recipientId: item.recipientId,
        amountCents,
        explanation: item.explanation,
      });
    }

    if (fixedTotal > totalCents) {
      unresolved.push(
        'The fixed allocations exceed the total payment amount.',
      );
    }

    // Step 7: Percentages apply to the balance after fixed amounts.
    const remainingAfterFixed =
      totalCents > fixedTotal
        ? totalCents - fixedTotal
        : 0n;

    let percentageAllocated = 0n;

    for (const item of percentageAllocations) {
      const amountCents = this.calculatePercentage(
        remainingAfterFixed,
        item.percentage,
      );

      percentageAllocated += amountCents;

      calculatedLines.push({
        recipientId: item.recipientId,
        amountCents,
        explanation: item.explanation,
      });
    }

    if (percentageAllocated > remainingAfterFixed) {
      unresolved.push(
        'The percentage allocations exceed the remaining payment balance.',
      );
    }

    // Step 8: Calculate the remainder allocation.
    const remainingAfterPercentages =
      remainingAfterFixed > percentageAllocated
        ? remainingAfterFixed - percentageAllocated
        : 0n;

    if (remainderAllocation) {
      calculatedLines.push({
        recipientId: remainderAllocation.recipientId,
        amountCents: remainingAfterPercentages,
        explanation: remainderAllocation.explanation,
      });
    } else if (
      fixedTotal + percentageAllocated !== totalCents
    ) {
      unresolved.push(
        'The allocations do not account for the full payment amount. Add a remaining-balance recipient or adjust the percentages.',
      );
    }

    // Step 9: Validate the final allocation sum.
    const allocationSum = calculatedLines.reduce(
      (sum, line) => sum + line.amountCents,
      0n,
    );

    if (allocationSum !== totalCents) {
      unresolved.push(
        `The calculated allocations total $${(
          Number(allocationSum) / 100
        ).toFixed(2)}, but the payment total is $${parsed.totalDollars.toFixed(2)}.`,
      );
    }

    if (
      calculatedLines.some(
        (line) => line.amountCents <= 0n,
      )
    ) {
      unresolved.push(
        'Every recipient allocation must be greater than zero.',
      );
    }

    // Step 10: Validate recipient bank details.
    const selectedRecipients = recipients.filter(
      (recipient) =>
        usedRecipientIds.has(recipient.id),
    );

    for (const recipient of selectedRecipients) {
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

    // Step 11: Include active business rules for review.
    const ruleNotes = rules.map(
      (rule) => `${rule.name}: ${rule.description}`,
    );

    const clarification = [
      ...new Set(unresolved),
      ...(ruleNotes.length
        ? [
            `Review business rules: ${ruleNotes.join(' | ')}`,
          ]
        : []),
    ];

    const status = unresolved.length
      ? 'NEEDS_CLARIFICATION'
      : 'PENDING_APPROVAL';

    // Step 12: Create the draft.
    // No money is transferred here.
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
          create: calculatedLines,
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
