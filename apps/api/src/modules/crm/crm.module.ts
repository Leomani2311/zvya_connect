import { Module } from "@nestjs/common";
import { AutomationModule } from "../automation/automation.module.js";
import { ConsentController, CrmMetadataController, CustomerController, LeadController, PublicLeadCaptureController, TaskController } from "./crm.controller.js";
import { CrmService } from "./crm.service.js";
import { AdLeadsController, AdLeadsService, PublicAdLeadsController } from "./ad-leads.controller.js";
import { LogoController, LogoService, PublicLogoController } from "./logo.controller.js";

@Module({
  imports: [AutomationModule],
  controllers: [CustomerController, LeadController, TaskController, CrmMetadataController, ConsentController, PublicLeadCaptureController, LogoController, PublicLogoController, AdLeadsController, PublicAdLeadsController],
  providers: [CrmService, LogoService, AdLeadsService],
  exports: [CrmService, LogoService],
})
export class CrmModule {}
