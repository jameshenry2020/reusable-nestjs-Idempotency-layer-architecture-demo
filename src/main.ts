import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { json } from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
    const app = await NestFactory.create(AppModule);

    // Enforce body size limit to protect against oversized payloads and memory exhaustion
    app.use(json({ limit: '100kb' }));

    app.useGlobalPipes(
        new ValidationPipe({
            transform: true,
            whitelist: true,
            forbidNonWhitelisted: true,
        }),
    );

    const port = process.env.PORT ?? 3000;
    await app.listen(port);

    const logger = new Logger('Bootstrap');
    logger.log(`Application listening on port ${port}`);
}

bootstrap();
