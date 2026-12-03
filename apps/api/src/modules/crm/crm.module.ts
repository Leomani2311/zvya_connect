import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { ConsentController, CrmMetadataController, CustomerController, LeadController, PublicLeadCaptureController, TaskController } from "./crm.controller.js";
import { CrmService } from "./crm.service.js";

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }])],
  controllers: [CustomerController, LeadController, TaskController, CrmMetadataController, ConsentController, PublicLeadCaptureController],
  providers: [CrmService],
})
export class CrmModule {}
