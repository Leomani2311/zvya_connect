import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { prisma } from "@zyva/database";

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly client = prisma;
  async onModuleDestroy() { await this.client.$disconnect(); }
}
