import { Module } from '@nestjs/common';
import { AgentController } from './agent.controller';
import { AgentService } from './agent.service';
import { SieModule } from '../sie/sie.module';

@Module({ imports: [SieModule], controllers: [AgentController], providers: [AgentService] })
export class AgentModule {}
