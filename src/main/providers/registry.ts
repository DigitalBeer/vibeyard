import type { ProviderId, CliProviderMeta } from '../../shared/types';
import type { CliProvider } from './provider';
import { ClaudeProvider, createClaudeVariant } from './claude-provider';
import { CodexProvider } from './codex-provider';
import { CopilotProvider } from './copilot-provider';
import { GeminiProvider } from './gemini-provider';

const providers = new Map<ProviderId, CliProvider>();

export function initProviders(): void {
  registerProvider(new ClaudeProvider());
  registerProvider(new CodexProvider());
  registerProvider(new CopilotProvider());
  registerProvider(new GeminiProvider());
  // Agent-wrapper variants (CC-Mirror / Ollama)
  registerProvider(createClaudeVariant('claude-coder',       'Coder',       'sb-coder'));
  registerProvider(createClaudeVariant('claude-lead-coder',  'Lead Coder',  'sb-lead-coder'));
  registerProvider(createClaudeVariant('claude-reviewer',    'Reviewer',    'sb-reviewer'));
  registerProvider(createClaudeVariant('claude-qa',          'QA',          'sb-qa'));
  registerProvider(createClaudeVariant('claude-analyst',     'Analyst',     'sb-analyst'));
}

export function registerProvider(provider: CliProvider): void {
  providers.set(provider.meta.id, provider);
}

export function getProvider(id: ProviderId): CliProvider {
  const provider = providers.get(id);
  if (!provider) {
    throw new Error(`Unknown CLI provider: ${id}`);
  }
  return provider;
}

export function getAllProviders(): CliProvider[] {
  return Array.from(providers.values());
}

export function getProviderMeta(id: ProviderId): CliProviderMeta {
  return getProvider(id).meta;
}

export function getAllProviderMetas(): CliProviderMeta[] {
  return getAllProviders().map(p => p.meta);
}

export function getAvailableProviderIds(): ProviderId[] {
  return getAllProviders()
    .filter(p => p.validatePrerequisites())
    .map(p => p.meta.id);
}
