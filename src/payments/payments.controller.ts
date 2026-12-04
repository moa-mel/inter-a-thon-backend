import { Controller, Get, Param, Post, BadRequestException } from '@nestjs/common';
import { BusinessId } from '../common/business-id.decorator';
import { PaymentsService } from './payments.service';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Get(':id')
  get(@BusinessId() businessId: string | undefined, @Param('id') id: string) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.getDraft(businessId, id);
  }

  @Post(':id/approve')
  approve(@BusinessId() businessId: string | undefined, @Param('id') id: string) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.approve(businessId, id);
  }

  @Post(':id/execute')
  execute(@BusinessId() businessId: string | undefined, @Param('id') id: string) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.executeMock(businessId, id);
  }
}
