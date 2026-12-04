import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateRecipientDto } from './dto';

@Injectable()
export class RecipientsService {
  constructor(private readonly prisma: PrismaService) {}

  create(businessId: string, dto: CreateRecipientDto) {
    return this.prisma.recipient.create({ data: { ...dto, businessId } });
  }

  findAll(businessId: string) {
    return this.prisma.recipient.findMany({
      where: { businessId }, orderBy: { createdAt: 'desc' },
    });
  }
}
