import { IsArray, IsOptional, IsString, MinLength } from 'class-validator';

export class CreateRecipientDto {
  @IsString() @MinLength(2) name!: string;
  @IsOptional() @IsArray() @IsString({ each: true }) aliases?: string[];
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() accountName?: string;
  @IsOptional() @IsString() bankName?: string;
  @IsOptional() @IsString() accountNumber?: string;
}
