// TODO(P3-Task8): replace with full intercept + healing + AI strategies implementation.
import type { HealingOrchestrator } from '@xenon/core';
import type { HubClient } from '../hub-client/HubClient';
import type { AICommandService } from './AICommandService';

interface CommandInterceptorDeps {
  orchestrator:      HealingOrchestrator;
  aiCommandService:  AICommandService;
  hubClient:         HubClient;
  enableSelfHealing: boolean;
}

export class CommandInterceptor {
  constructor(private readonly deps: CommandInterceptorDeps) {}
}
