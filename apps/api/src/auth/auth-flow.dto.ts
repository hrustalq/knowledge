import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { vmsg } from '../common/validation.js';

export class SignupDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: 'Ada Lovelace' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  displayName!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8, { message: vmsg('minLength') })
  @MaxLength(200, { message: vmsg('maxLength') })
  password!: string;
}

export class RegistrationRequestDto extends SignupDto {
  @ApiPropertyOptional({ description: 'Fresh kr_ password-reset link for a closed registration. Sets a new password and reapplies atomically.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  resetToken?: string;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: vmsg('maxLength') })
  justification?: string;
}

export class LoginDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  email!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password!: string;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'you@example.com' })
  @IsEmail()
  email!: string;
}

export class ResetPasswordDto {
  @ApiProperty({ description: 'kr_ token from the reset link' })
  @IsString()
  @IsNotEmpty()
  token!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8, { message: vmsg('minLength') })
  @MaxLength(200, { message: vmsg('maxLength') })
  password!: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  currentPassword!: string;

  @ApiProperty({ minLength: 8 })
  @IsString()
  @MinLength(8, { message: vmsg('minLength') })
  @MaxLength(200, { message: vmsg('maxLength') })
  newPassword!: string;
}

export class VerifyEmailDto {
  @ApiProperty({ description: 'kv_ token from the confirmation link' })
  @IsString()
  @IsNotEmpty()
  token!: string;
}
