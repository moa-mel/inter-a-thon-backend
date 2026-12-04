import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import { PrismaService } from '../prisma/prisma.service';
import { SieService } from '../sie/sie.service';

type ParsedAllocation = {
  recipientLabel: string;
  amountNaira: number;
  percentage: number;
  isRemainder: boolean;
  explanation: string;
};
type ParsedInstruction = { totalNaira: number; allocations: ParsedAllocation[]; notes: string };

@Injectable()
export class AgentService {
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sie: SieService,
    config: ConfigService,
  ) {
    const key = config.get<string>('GEMINI_API_KEY');
    if (!key) throw new Error('GEMINI_API_KEY is required');
    this.ai = new GoogleGenAI({ apiKey: key });
    this.model = config.get('GEMINI_MODEL', 'gemini-2.5-flash');
  }

  async createDraft(businessId: string, instruction: string) {
    let parsed: ParsedInstruction;
    try {
      const response = await this.ai.models.generateContent({
        model: this.model,
        contents: `Extract a proposed payment plan from this instruction. Do not invent facts.
Return JSON with totalNaira (number), allocations (array of recipientLabel, amountNaira,
percentage, isRemainder, explanation), and notes.
Use amountNaira=0 and percentage=0 when not specified. Exactly one allocation may be remainder.
Instruction: ${instruction}`,
        config: {
          responseMimeType: 'application/json',
          responseJsonSchema: {
            type: 'object',
            properties: {
              totalNaira: { type: 'number' },
              allocations: { type: 'array', items: { type: 'object', properties: {
                recipientLabel: { type: 'string' }, amountNaira: { type: 'number' },
                percentage: { type: 'number' }, isRemainder: { type: 'boolean' },
                explanation: { type: 'string' },
              }, required: ['recipientLabel', 'amountNaira', 'percentage', 'isRemainder', 'explanation'] } },
              notes: { type: 'string' },
            },
            required: ['totalNaira', 'allocations', 'notes'],
          },
        },
      });
      if (!response.text) throw new Error('Empty model response');
      parsed = JSON.parse(response.text);
    } catch (error) {
      throw new ServiceUnavailableException(`Could not interpret instruction: ${(error as Error).message}`);
    }

    if (!Number.isFinite(parsed.totalNaira) || parsed.totalNaira <= 0 ||
        !Array.isArray(parsed.allocations) || parsed.allocations.length === 0) {
      throw new BadRequestException('The instruction is missing a valid total or allocations.');
    }

    const totalKobo = BigInt(Math.round(parsed.totalNaira * 100));
    const [recipients, rules] = await Promise.all([
      this.prisma.recipient.findMany({ where: { businessId } }),
      this.prisma.businessRule.findMany({ where: { businessId, active: true } }),
    ]);

    const lines: Array<{ recipientId: string; amountKobo: bigint; explanation: string }> = [];
    const unresolved: string[] = [];
    const usedRecipientIds = new Set<string>();
    let allocated = 0n;
    let remainderAt = -1;

    for (const item of parsed.allocations) {
      const label = String(item.recipientLabel ?? '').trim();
      if (!label) { unresolved.push('An allocation has no recipient name.'); continue; }

      const exact = recipients.find((r) =>
        r.name.toLowerCase() === label.toLowerCase() ||
        r.aliases.some((a) => a.toLowerCase() === label.toLowerCase()));
      const ranked = await this.sie.rerank(label, recipients.map((r) => ({
        id: r.id, name: r.name, aliases: r.aliases, description: r.description,
      })));
      const best = ranked[0];
      const chosen = exact ?? (best && best.score >= 0.8 ? recipients.find((r) => r.id === best.id) : undefined);

      if (!chosen) {
        unresolved.push(`Please confirm which recipient "${label}" refers to. Suggestions: ${ranked.slice(0, 3).map(x => x.name).join(', ') || 'none'}.`);
        continue;
      }
      if (usedRecipientIds.has(chosen.id)) {
        unresolved.push(`"${chosen.name}" appears more than once. Combine or clarify the allocations.`);
        continue;
      }
      usedRecipientIds.add(chosen.id);

      let amount = 0n;
      if (item.isRemainder) {
        if (remainderAt !== -1) { unresolved.push('Only one remaining-balance allocation is allowed.'); continue; }
        remainderAt = lines.length;
      } else if (Number.isFinite(item.amountNaira) && item.amountNaira > 0) {
        amount = BigInt(Math.round(item.amountNaira * 100));
      } else if (Number.isFinite(item.percentage) && item.percentage > 0 && item.percentage <= 100) {
        amount = totalKobo * BigInt(Math.round(item.percentage * 100)) / 10000n;
      } else {
        unresolved.push(`No valid amount or percentage was specified for ${chosen.name}.`);
        continue;
      }
      if (!item.isRemainder) allocated += amount;
      lines.push({ recipientId: chosen.id, amountKobo: amount, explanation: item.explanation ?? '' });
    }

    if (remainderAt >= 0 && lines[remainderAt]) {
      lines[remainderAt].amountKobo = totalKobo - allocated;
    }

    const sum = lines.reduce((n, line) => n + line.amountKobo, 0n);
    if (sum !== totalKobo) unresolved.push(`Allocations total ₦${(Number(sum) / 100).toLocaleString()} but the payment total is ₦${parsed.totalNaira.toLocaleString()}.`);
    if (lines.some((line) => line.amountKobo <= 0n)) unresolved.push('Every recipient allocation must be greater than zero.');

    const selected = recipients.filter((r) => usedRecipientIds.has(r.id));
    for (const r of selected) {
      if (!r.accountName || !r.bankName || !r.accountNumber) {
        unresolved.push(`Missing bank/payment details for ${r.name}. Add the recipient details before approval.`);
      }
    }

    // Business rules are surfaced for owner review. Hard enforcement rules should be
    // represented as structured rule types and checked deterministically.
    const ruleNotes = rules.map((r) => `${r.name}: ${r.description}`);
    const clarification = [...unresolved, ...(ruleNotes.length ? [`Review business rules: ${ruleNotes.join(' | ')}`] : [])];

    const status = unresolved.length ? 'NEEDS_CLARIFICATION' : 'PENDING_APPROVAL';
    return this.prisma.paymentDraft.create({
      data: {
        businessId, instruction, totalKobo, status,
        agentNotes: parsed.notes,
        clarification: clarification.length ? clarification.join('\n') : null,
        lines: { create: lines },
      },
      include: { lines: { include: { recipient: true } } },
    });
  }
}
