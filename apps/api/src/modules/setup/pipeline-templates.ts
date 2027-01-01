/**
 * Ready-made pipelines a business can start from, grouped by the onboarding catalogue's industries
 * (Industry.key / BusinessCategory.key). They only prefill POST /pipelines: nothing is created until a
 * member with settings.manage chooses one, and every stage can be changed afterwards.
 *
 * A template is suggested to a workspace whose profile matches one of its categories (best) or, with
 * no categories listed, its industry. "general" templates suit any business and are always offered.
 */
export type TemplateStage = { name: string; outcome: "OPEN" | "WON" | "LOST" };
export type PipelineTemplate = {
  key: string; name: string; description: string;
  industry: string; categories: string[];
  stages: TemplateStage[];
};

const open = (...names: string[]): TemplateStage[] => names.map((name) => ({ name, outcome: "OPEN" }));
const won = (name: string): TemplateStage => ({ name, outcome: "WON" });
const lost = (name: string): TemplateStage => ({ name, outcome: "LOST" });

export const INDUSTRY_LABELS: Record<string, string> = {
  general: "Any business", healthcare: "Healthcare", education: "Education", retail: "Retail", real_estate: "Real estate",
  professional_services: "Professional services", manufacturing: "Manufacturing", food_hospitality: "Food and hospitality",
  logistics: "Logistics", technology: "Technology", other: "Other",
};

export const PIPELINE_TEMPLATES: PipelineTemplate[] = [
  // Any business
  { key: "simple", name: "Simple", description: "Enquiries that are answered, then won or lost", industry: "general", categories: [], stages: [...open("New lead", "Contacted"), won("Won"), lost("Lost")] },
  { key: "sales", name: "Sales", description: "Quotes and proposals", industry: "general", categories: [], stages: [...open("New lead", "Contacted", "Qualified", "Proposal sent", "Negotiation"), won("Won"), lost("Lost")] },
  { key: "bookings", name: "Bookings", description: "Visits, demos or appointments", industry: "general", categories: [], stages: [...open("Enquiry", "Booked", "Attended"), won("Became a customer"), lost("Didn't go ahead")] },

  // Healthcare
  { key: "patient_enquiries", name: "Patient enquiries", description: "From first call to starting treatment", industry: "healthcare", categories: ["healthcare_clinic", "healthcare_hospital", "healthcare_dental_clinic", "healthcare_telemedicine"], stages: [...open("Enquiry", "Called back", "Consultation booked", "Consulted", "Treatment plan shared"), won("Treatment started"), lost("Not proceeding")] },
  { key: "diagnostic_bookings", name: "Test bookings", description: "Tests and health packages, up to the report", industry: "healthcare", categories: ["healthcare_diagnostic_centre"], stages: [...open("Enquiry", "Test booked", "Sample collected"), won("Report delivered"), lost("Cancelled")] },
  { key: "pharmacy_orders", name: "Pharmacy orders", description: "Prescriptions and refills to delivery", industry: "healthcare", categories: ["healthcare_pharmacy"], stages: [...open("Enquiry", "Prescription received", "Order confirmed"), won("Delivered"), lost("Cancelled")] },
  { key: "home_care", name: "Home care", description: "Assessment to care starting at home", industry: "healthcare", categories: ["healthcare_home_healthcare"], stages: [...open("Enquiry", "Assessment visit", "Care plan shared"), won("Care started"), lost("Declined")] },

  // Education
  { key: "admissions", name: "Admissions", description: "Enquiry, counselling, application and enrolment", industry: "education", categories: ["education_school", "education_college", "education_university"], stages: [...open("Enquiry", "Counselling", "Campus visit", "Application submitted", "Documents verified"), won("Enrolled"), lost("Not joining")] },
  { key: "course_signups", name: "Course sign-ups", description: "Demo class to fee paid", industry: "education", categories: ["education_coaching_centre", "education_training_institute", "education_online_education"], stages: [...open("Enquiry", "Demo class booked", "Demo attended", "Follow-up"), won("Fee paid"), lost("Dropped")] },

  // Retail
  { key: "store_enquiries", name: "Store enquiries", description: "Product questions to a purchase", industry: "retail", categories: ["retail_retail_shop", "retail_supermarket"], stages: [...open("Enquiry", "Details shared", "Store visit"), won("Purchased"), lost("Lost")] },
  { key: "online_orders", name: "Online orders", description: "Abandoned carts and order follow-ups", industry: "retail", categories: ["retail_ecommerce"], stages: [...open("Enquiry", "Cart abandoned", "Reminder sent"), won("Ordered"), lost("Lost")] },
  { key: "trade_orders", name: "Trade orders", description: "Catalogue, quote and purchase order", industry: "retail", categories: ["retail_wholesale", "retail_distributor"], stages: [...open("Enquiry", "Catalogue sent", "Quote sent", "Negotiation"), won("Order placed"), lost("Lost")] },
  { key: "franchise_partners", name: "Franchise partners", description: "Applicants to a signed agreement", industry: "retail", categories: ["retail_franchise"], stages: [...open("Enquiry", "Intro call", "Application", "Site evaluation"), won("Agreement signed"), lost("Not a fit")] },

  // Real estate
  { key: "property_sales", name: "Property sales", description: "Requirement, site visits and booking", industry: "real_estate", categories: ["real_estate_real_estate_agency", "real_estate_property_developer"], stages: [...open("Enquiry", "Requirement captured", "Site visit scheduled", "Site visit done", "Negotiation"), won("Booked"), lost("Lost")] },
  { key: "rentals", name: "Rentals", description: "Viewings to a signed lease", industry: "real_estate", categories: ["real_estate_property_management", "real_estate_real_estate_agency"], stages: [...open("Enquiry", "Viewing", "Application"), won("Lease signed"), lost("Lost")] },
  { key: "construction_projects", name: "Construction projects", description: "Site survey, estimate and contract", industry: "real_estate", categories: ["real_estate_construction_company"], stages: [...open("Enquiry", "Site survey", "Estimate sent", "Negotiation"), won("Contract signed"), lost("Lost")] },

  // Professional services
  { key: "client_projects", name: "Client projects", description: "Discovery call, proposal and engagement", industry: "professional_services", categories: ["professional_services_consulting_firm", "professional_services_digital_marketing_agency", "professional_services_accounting_firm"], stages: [...open("Enquiry", "Discovery call", "Proposal sent", "Negotiation"), won("Engaged"), lost("Lost")] },
  { key: "legal_matters", name: "Legal matters", description: "Consultation to retained", industry: "professional_services", categories: ["professional_services_legal_services"], stages: [...open("Enquiry", "Conflict check", "Consultation", "Engagement letter sent"), won("Retained"), lost("Declined")] },
  { key: "hiring_clients", name: "Hiring clients", description: "Employer briefs to a placement", industry: "professional_services", categories: ["professional_services_recruitment_agency"], stages: [...open("Enquiry", "Requirement brief", "Candidates shared", "Interviews"), won("Placement made"), lost("Lost")] },

  // Manufacturing
  { key: "b2b_orders", name: "B2B orders", description: "Specs, samples, quotation and purchase order", industry: "manufacturing", categories: ["manufacturing_factory", "manufacturing_textile", "manufacturing_food_processing", "manufacturing_electronics", "manufacturing_industrial_supplier"], stages: [...open("Enquiry", "Requirement received", "Sample sent", "Quotation sent", "Negotiation"), won("Purchase order"), lost("Lost")] },
  { key: "dealer_network", name: "Dealers and distributors", description: "Signing up channel partners", industry: "manufacturing", categories: ["manufacturing_industrial_supplier", "manufacturing_electronics", "manufacturing_food_processing"], stages: [...open("Enquiry", "Intro meeting", "Documents shared"), won("Agreement signed"), lost("Not proceeding")] },

  // Food and hospitality
  { key: "events_catering", name: "Events and catering", description: "Menu, tasting, quote and advance", industry: "food_hospitality", categories: ["food_hospitality_catering", "food_hospitality_restaurant", "food_hospitality_hotel", "food_hospitality_cafe"], stages: [...open("Enquiry", "Menu shared", "Tasting", "Quote sent"), won("Advance paid"), lost("Lost")] },
  { key: "group_bookings", name: "Group and corporate stays", description: "Rates, site visit and contract", industry: "food_hospitality", categories: ["food_hospitality_hotel"], stages: [...open("Enquiry", "Rates shared", "Site visit", "Contract sent"), won("Confirmed"), lost("Lost")] },
  { key: "meal_subscriptions", name: "Meal subscriptions", description: "Corporate and regular meal plans", industry: "food_hospitality", categories: ["food_hospitality_cloud_kitchen", "food_hospitality_catering"], stages: [...open("Enquiry", "Sample meal", "Quote sent"), won("Subscribed"), lost("Lost")] },

  // Logistics
  { key: "freight_quotes", name: "Shipping contracts", description: "Lanes, quote, trial and contract", industry: "logistics", categories: ["logistics_transport_company", "logistics_delivery_service", "logistics_courier"], stages: [...open("Enquiry", "Requirement captured", "Quote sent", "Trial shipment"), won("Contract signed"), lost("Lost")] },
  { key: "warehouse_space", name: "Warehouse space", description: "Site visit to agreement", industry: "logistics", categories: ["logistics_warehouse"], stages: [...open("Enquiry", "Site visit", "Proposal sent"), won("Agreement signed"), lost("Lost")] },

  // Technology
  { key: "saas_trials", name: "Trials to paid", description: "Sign-ups through onboarding to a paid plan", industry: "technology", categories: ["technology_saas_company", "technology_technology_startup"], stages: [...open("Signed up", "Onboarding call", "Trial active", "Proposal"), won("Paid"), lost("Lost")] },
  { key: "tech_sales", name: "B2B sales", description: "Discovery, demo, proposal and close", industry: "technology", categories: ["technology_saas_company", "technology_it_services"], stages: [...open("Lead", "Discovery", "Demo", "Proposal", "Negotiation"), won("Won"), lost("Lost")] },
  { key: "software_projects", name: "Software projects", description: "Scoping, estimate and statement of work", industry: "technology", categories: ["technology_software_development", "technology_it_services"], stages: [...open("Enquiry", "Scoping call", "Estimate sent", "Contract review"), won("Contract signed"), lost("Lost")] },

  // Other
  { key: "vehicle_sales", name: "Vehicle sales", description: "Test drive, quote and finance to delivery", industry: "other", categories: ["other_automotive"], stages: [...open("Enquiry", "Test drive", "Quote sent", "Finance"), won("Booked"), lost("Lost")] },
  { key: "salon_clients", name: "New clients", description: "Consultation to a first package", industry: "other", categories: ["other_beauty_wellness"], stages: [...open("Enquiry", "Consultation booked", "First visit"), won("Package bought"), lost("Lost")] },
  { key: "donors", name: "Donors", description: "Prospects to donations", industry: "other", categories: ["other_nonprofit"], stages: [...open("Prospect", "Contacted", "Meeting", "Pledged"), won("Donated"), lost("Declined")] },
  { key: "farm_orders", name: "Produce orders", description: "Buyers, samples and orders", industry: "other", categories: ["other_agriculture"], stages: [...open("Enquiry", "Sample or farm visit", "Quote sent"), won("Order placed"), lost("Lost")] },
];

/** How well a template fits a workspace: 2 for its category, 1 for its industry, 0 otherwise. */
export function templateFit(t: PipelineTemplate, industryKey: string | null, categoryKey: string | null): number {
  if (categoryKey && t.categories.includes(categoryKey)) return 2;
  if (industryKey && t.industry === industryKey) return 1;
  return 0;
}
