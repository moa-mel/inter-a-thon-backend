import { IsString, MinLength } from 'class-validator';

export class CreateDraftDto {
  @IsString() @MinLength(10) instruction!: string;
}
