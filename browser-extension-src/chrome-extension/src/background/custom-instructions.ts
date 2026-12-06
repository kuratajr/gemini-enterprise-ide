/**
 * Extension-wide owner for custom-instruction mutations.
 *
 * Every content context sends its migration or edit request here. Reads and
 * the conditional write are one serialized operation, so a delayed migration
 * can never overwrite a confirmed save from another tab.
 */
import { createLogger } from '@extension/shared/lib/logger';
import {
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  isValidCustomInstructionsRecord,
  resolveInitialCustomInstructions,
  sanitizeCustomInstructionsValue,
  type CustomInstructionsMutationRequest,
  type CustomInstructionsMutationResponse,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';

const logger = createLogger('CustomInstructions');

let mutationQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const pending = mutationQueue.then(operation);
  mutationQueue = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}

async function readAuthoritativeRecord(): Promise<CustomInstructionsRecord | null> {
  const result = await chrome.storage.local.get(CUSTOM_INSTRUCTIONS_STORAGE_KEY);
  const record = result?.[CUSTOM_INSTRUCTIONS_STORAGE_KEY];
  return isValidCustomInstructionsRecord(record) ? record : null;
}

async function mutate(request: CustomInstructionsMutationRequest): Promise<CustomInstructionsMutationResponse> {
  const value = sanitizeCustomInstructionsValue(request.value);
  if (!value) {
    return { ok: false, error: 'invalid_request' };
  }

  if (request.mode === 'migrate') {
    // Read and conditionally write in the same serialized operation. If
    // another tab already saved, its record is authoritative and is returned
    // to the migrating context instead of being overwritten.
    const existing = await readAuthoritativeRecord();
    const resolution = resolveInitialCustomInstructions(existing, value);

    if (resolution.source === 'chrome') {
      return { ok: true, record: existing, written: false };
    }

    if (!resolution.shouldPersistToChrome) {
      return { ok: true, record: null, written: false };
    }

    const record: CustomInstructionsRecord = { ...resolution.value, updatedAt: Date.now() };
    await chrome.storage.local.set({ [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: record });
    return { ok: true, record, written: true };
  }

  if (request.mode === 'edit') {
    const record: CustomInstructionsRecord = { ...value, updatedAt: Date.now() };
    await chrome.storage.local.set({ [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: record });
    return { ok: true, record, written: true };
  }

  return { ok: false, error: 'invalid_request' };
}

export function handleCustomInstructionsMutation(
  message: unknown,
  sendResponse: (response: CustomInstructionsMutationResponse) => void,
): void {
  const request = message as Partial<CustomInstructionsMutationRequest> | null;
  if (
    !request ||
    typeof request !== 'object' ||
    request.type !== CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE ||
    (request.mode !== 'migrate' && request.mode !== 'edit')
  ) {
    sendResponse({ ok: false, error: 'invalid_request' });
    return;
  }

  enqueue(() => mutate(request as CustomInstructionsMutationRequest))
    .then(response => sendResponse(response))
    .catch(error => {
      // Never log instruction content; only the failure itself.
      logger.warn('[CustomInstructions] Mutation failed:', error);
      sendResponse({ ok: false, error: 'storage_error' });
    });
}
