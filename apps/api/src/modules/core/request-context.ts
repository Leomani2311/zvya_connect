import type { Request } from "express";

export type AuthenticatedRequest = Request & {
  userId?: string;
  organisationId?: string;
  membershipRole?: string;
};
