import { Body, Controller, Get, Post, BadRequestException } from '@nestjs/common';
import { BusinessId } from '../common/business-id.decorator';
import { CreateRecipientDto } from './dto';
import { RecipientsService } from './recipients.service';

@Controller('recipients')
export class RecipientsController {
  constructor(private readonly service: RecipientsService) {}

  @Post()
  create(@BusinessId() businessId: string | undefined, @Body() dto: CreateRecipientDto) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.create(businessId, dto);
  }

  @Get()
  findAll(@BusinessId() businessId: string | undefined) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.findAll(businessId);
  }
}
