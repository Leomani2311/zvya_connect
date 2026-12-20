import { Module } from "@nestjs/common";
import { AutomationModule } from "../automation/automation.module.js";
import { ConsentController, CrmMetadataController, CustomerController, LeadController, PublicLeadCaptureController, TaskController } from "./crm.controller.js";
import { CrmService } from "./crm.service.js";

@Module({
  imports: [AutomationModule],
  controllers: [CustomerController, LeadController, TaskController, CrmMetadataController, ConsentController, PublicLeadCaptureController],
  providers: [CrmService],
  exports: [CrmService],
})
export class CrmModule {}
