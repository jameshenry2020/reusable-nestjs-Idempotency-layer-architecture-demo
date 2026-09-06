import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "generated/prisma/client";
import { DatabaseConfiguration } from "src/config/app.config";


@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(PrismaService.name);
    constructor(private readonly config: DatabaseConfiguration) {
        const connectionString = config.databaseUrl
        if (!connectionString) {
            throw new Error(
                'DATABASE_URL is not configured. Ensure it is set in .env or AppConfig.',
            );
        }

        const adapter = new PrismaPg({ connectionString });

        super({
            adapter,
            log: ['error', 'warn'],
        });

        this.logger.log(
            `PrismaService initialized (source: ${config.databaseUrl ? 'AppConfig' : 'process.env'})`,
        );
    }

    async onModuleInit() {
        await this.$connect().catch((err: unknown) => {
            this.logger.error(`Failed to connect to database onModuleInit`, err);
            throw err;
        });
    }

    async onModuleDestroy() {
        await this.$disconnect();
    }
}