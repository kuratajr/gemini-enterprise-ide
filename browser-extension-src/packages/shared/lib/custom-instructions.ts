/**
 * Shared contract for custom-instruction persistence.
 *
 * The background service worker is the single extension-wide owner of the
 * read-conditionally-write decision. Content contexts only send `migrate` or
 * `edit` requests; they never decide from a stale snapshot or write directly.
 */

export const CUSTOM_INSTRUCTIONS_STORAGE_KEY = 'mcp_custom_instructions';
export const CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE = 'custom-instructions:mutate';

export interface CustomInstructionsValue {
  customInstructions: string;
  customInstructionsEnabled: boolean;
}

export interface CustomInstructionsRecord extends CustomInstructionsValue {
  updatedAt?: number;
}

export type CustomInstructionsMutationMode = 'migrate' | 'edit';

export interface CustomInstructionsMutationRequest {
  type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
  mode: CustomInstructionsMutationMode;
  value: CustomInstructionsValue;
}

export type CustomInstructionsMutationError = 'invalid_request' | 'storage_error';

export type CustomInstructionsMutationResponse =
  | { ok: true; record: CustomInstructionsRecord | null; written: boolean }
  | { ok: false; error: CustomInstructionsMutationError };

export type CustomInstructionsSource = 'chrome' | 'legacy' | 'default';

export interface CustomInstructionsResolution {
  value: CustomInstructionsValue;
  shouldPersistToChrome: boolean;
  source: CustomInstructionsSource;
}

export function isDefaultCustomInstructions(value: CustomInstructionsValue): boolean {
  return value.customInstructions.length === 0 && value.customInstructionsEnabled === false;
}

export function sanitizeCustomInstructionsValue(value: unknown): CustomInstructionsValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Partial<CustomInstructionsValue>;
  if (typeof candidate.customInstructions !== 'string' || typeof candidate.customInstructionsEnabled !== 'boolean') {
    return null;
  }
  return {
    customInstructions: candidate.customInstructions,
    customInstructionsEnabled: candidate.customInstructionsEnabled,
  };
}

export function isValidCustomInstructionsRecord(value: unknown): value is CustomInstructionsRecord {
  return sanitizeCustomInstructionsValue(value) !== null;
}

/**
 * Decide which source wins when a content context asks to migrate its legacy
 * page copy. A valid extension record always wins, even when empty/disabled, so
 * an intentional clear is never resurrected. Default legacy values never write
 * an empty tombstone. This pure function is used by the background owner and
 * by unit tests.
 */
export function resolveInitialCustomInstructions(
  chromeStored: unknown,
  legacyLocalStored: CustomInstructionsValue | null | undefined,
): CustomInstructionsResolution {
  const existing = sanitizeCustomInstructionsValue(chromeStored);
  if (existing) {
    return {
      value: existing,
      shouldPersistToChrome: false,
      source: 'chrome',
    };
  }

  const legacy = sanitizeCustomInstructionsValue(legacyLocalStored);
  if (legacy && !isDefaultCustomInstructions(legacy)) {
    return {
      value: legacy,
      shouldPersistToChrome: true,
      source: 'legacy',
    };
  }

  return {
    value: { customInstructions: '', customInstructionsEnabled: false },
    shouldPersistToChrome: false,
    source: 'default',
  };
}
