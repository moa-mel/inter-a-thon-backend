import { Module } from '@nestjs/common';
import { SieService } from './sie.service';

@Module({ providers: [SieService], exports: [SieService] })
export class SieModule {}
