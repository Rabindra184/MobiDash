// TODO(P3-Task10): replace with smartTap, visualTap, analyzeScreen, uiInventory.
import type { HealingOrchestrator } from '@xenon/core';

interface AICommandServiceDeps {
  orchestrator: HealingOrchestrator;
}

export class AICommandService {
  constructor(private readonly deps: AICommandServiceDeps) {}
}
