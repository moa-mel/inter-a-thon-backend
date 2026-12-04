import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  async getDraft(businessId: string, id: string) {
    const draft = await this.prisma.paymentDraft.findFirst({
      where: { id, businessId },
      include: { lines: { include: { recipient: true } }, transactions: true },
    });
    if (!draft) throw new NotFoundException('Payment draft not found');
    return draft;
  }

  async approve(businessId: string, id: string) {
    const draft = await this.prisma.paymentDraft.findFirst({
      where: { id, businessId }, include: { lines: { include: { recipient: true } } },
    });
    if (!draft) throw new NotFoundException('Payment draft not found');
    if (draft.status !== 'PENDING_APPROVAL') throw new BadRequestException('Draft is not ready for approval');
    if (!draft.lines.length || draft.lines.some(l => l.amountCents <= 0n ||
      !l.recipient.accountName || !l.recipient.bankName || !l.recipient.accountNumber)) {
      throw new BadRequestException('Draft failed final payment-detail validation');
    }
    const total = draft.lines.reduce((n, l) => n + l.amountCents, 0n);
    if (total !== draft.totalCents) throw new BadRequestException('Allocation total does not match payment total');

    const result = await this.prisma.paymentDraft.updateMany({
      where: { id, businessId, status: 'PENDING_APPROVAL' },
      data: { status: 'APPROVED' },
    });
    if (result.count !== 1) throw new BadRequestException('Draft has already changed state');
    return this.getDraft(businessId, id);
  }

  async executeMock(businessId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const draft = await tx.paymentDraft.findFirst({
        where: { id, businessId }, include: { lines: true },
      });
      if (!draft) throw new NotFoundException('Payment draft not found');
      if (draft.status !== 'APPROVED') throw new BadRequestException('Only approved drafts can be executed');

      const changed = await tx.paymentDraft.updateMany({
        where: { id, businessId, status: 'APPROVED' }, data: { status: 'EXECUTED' },
      });
      if (changed.count !== 1) throw new BadRequestException('Draft already processed');

      await tx.paymentTransaction.createMany({
        data: draft.lines.map(line => ({
          draftId: id, reference: `MOCK-${randomUUID()}`,
          amountCents: line.amountCents, status: 'SUCCESSFUL',
          providerMessage: 'Simulated transfer — no money moved',
        })),
      });
      return tx.paymentTransaction.findMany({ where: { draftId: id }, orderBy: { createdAt: 'asc' } });
    });
  }
}
