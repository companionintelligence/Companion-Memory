import {
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod/v3';

import { READ_CAPABILITY, RequireCapability } from '@ci/common/decorators';
import { EmbeddingGenerationService } from '@ci/common/embeddings';
import { ApplianceAdminGuard, JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';

import { LlmEndpointLockedError, LlmEndpointService } from '../services/LlmEndpointService';

const updateSchema = z
  .object({
    backend: z.enum(['ollama', 'openai_compatible']),
    port: z.coerce.number().int().min(1).max(65535),
    /** OpenAI-compatible only: where the server mounts its API (`/v1`; Lemonade `/api/v1`). Ignored on Ollama. */
    basePath: z
      .string()
      .trim()
      .max(200)
      .regex(
        /^\/?[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*\/?$|^\/?$/,
        'basePath must be a plain URL path such as /v1 or /api/v1',
      )
      .optional(),
    apiKey: z.string().trim().min(1).max(4096).optional(),
    clearApiKey: z.boolean().optional(),
  })
  .refine((value) => !(value.apiKey && value.clearApiKey), {
    message: 'apiKey and clearApiKey cannot be used together',
    path: ['clearApiKey'],
  });

/** Never display a path, credentials, query string, fragment or malformed server setting. */
function originOf(value: string | null): string | null {
  if (!value) {
    return null;
  }

  try {
    const url = new URL(value);

    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

@Controller('llm')
export class LlmEndpointController {
  constructor(
    private readonly llmEndpointService: LlmEndpointService,
    private readonly embeddings: EmbeddingGenerationService,
  ) {}

  /** Appliance routes only. No user data, credentials or live provider probes. */
  @UseGuards(JwtOrApiKeyAuthGuard)
  @RequireCapability(READ_CAPABILITY)
  @Get('destinations')
  @Header('Cache-Control', 'no-store')
  getDestinations(
    @Req()
    request: {
      user?: { role?: string };
      portalPrincipal?: { admin: boolean };
      apiKeyScopes?: string[];
    },
  ) {
    const driver = this.llmEndpointService.getOpenAiDriver();
    const ollama = this.llmEndpointService.getOllamaHost();
    const destination = this.embeddings.peekDestination();
    // Chat is already visible to signed-in members at GET /llm/endpoint. Additional
    // infrastructure addresses require an admin session, even for an owner's key.
    const adminSession =
      request.user?.role === 'admin' &&
      request.portalPrincipal?.admin !== false &&
      request.apiKeyScopes === undefined;
    const restricted =
      !adminSession && (destination.source === 'pinned' || (destination.source === 'ollama' && !!driver));

    return {
      chat: {
        origin: originOf(driver?.baseUrl ?? ollama),
        managed: this.llmEndpointService.getView().locked,
      },
      embeddings: {
        origin: restricted ? null : originOf(destination.url),
        source: destination.source,
        restricted,
        fallbackOrigin: adminSession && driver && destination.source !== 'pinned' ? originOf(ollama) : null,
      },
    };
  }

  @UseGuards(JwtOrApiKeyAuthGuard)
  @Get('endpoint')
  @HttpCode(200)
  getEndpoint() {
    return this.llmEndpointService.getView();
  }

  @UseGuards(JwtOrApiKeyAuthGuard)
  @Get('endpoint/preflight')
  @HttpCode(200)
  preflightEndpoint() {
    return this.llmEndpointService.preflight();
  }

  // The chat endpoint can receive every user's prompts, embeddings (depending on the
  // embedding route) and the stored bearer. Repointing it is an administrator's decision, not
  // any signed-in household member's (the reads above stay open to everyone).
  @UseGuards(JwtOrApiKeyAuthGuard, ApplianceAdminGuard)
  @Patch('endpoint')
  @HttpCode(200)
  updateEndpoint(@Body(new ValidationPipe(updateSchema)) body: z.infer<typeof updateSchema>) {
    try {
      return this.llmEndpointService.update(body);
    } catch (error) {
      if (error instanceof LlmEndpointLockedError) {
        throw new ConflictException(error.message);
      }

      throw error;
    }
  }
}
