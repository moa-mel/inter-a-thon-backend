import { Body, Controller, Post, BadRequestException } from '@nestjs/common';
import { BusinessId } from '../common/business-id.decorator';
import { AgentService } from './agent.service';
import { CreateDraftDto } from './dto';

@Controller('agent')
export class AgentController {
  constructor(private readonly service: AgentService) {}

  @Post('drafts')
  createDraft(@BusinessId() businessId: string | undefined, @Body() dto: CreateDraftDto) {
    if (!businessId) throw new BadRequestException('x-business-id header is required');
    return this.service.createDraft(businessId, dto.instruction);
  }
}
