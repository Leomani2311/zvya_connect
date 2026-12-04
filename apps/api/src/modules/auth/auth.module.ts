import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { AuthController } from "./auth.controller.js";
import { AuthService } from "./auth.service.js";
import { EmailService } from "./email.service.js";

@Module({ imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }])], controllers: [AuthController], providers: [AuthService, EmailService], exports: [EmailService] })
export class AuthModule {}
