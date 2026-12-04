import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './prisma/prisma.module';
import { RecipientsModule } from './recipients/recipients.module';
import { AgentModule } from './agent/agent.module';
import { PaymentsModule } from './payments/payments.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    RecipientsModule,
    AgentModule,
    PaymentsModule,
  ],
})
export class AppModule {}
