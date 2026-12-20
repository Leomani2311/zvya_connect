-- Privacy notice shown on the public enquiry form; its version is stored with consent given there.
ALTER TABLE "Organisation" ADD COLUMN "privacyNoticeUrl" VARCHAR(500);
ALTER TABLE "Organisation" ADD COLUMN "privacyNoticeVersion" VARCHAR(40);
