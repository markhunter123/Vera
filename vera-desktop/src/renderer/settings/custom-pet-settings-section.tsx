import { useCallback, useEffect, useRef, useState } from 'react';
import { EmptyState } from '@astryxdesign/core';
import { Badge, Button, Switch, useMountedRef, useToast, useUiLocale } from '@vera/ui';
import { SettingsRow, SettingsSection } from './settings-section';
import { settingsActionErrorMessage } from './settings-error-copy';
import { getSettingsPreferencesCopy } from '../locales/settings-preferences-copy.js';
import {
  reconcileCustomPetLibrary,
  removeCustomPet,
  upsertCustomPet,
  type CustomPetLibrarySnapshot,
} from './custom-pet-library-model.js';
import type { UpdateAppSettingsResult } from '@vera/core/settings';
import type { DesktopPetStatus } from '../../shared/desktop-pet-contract.js';

const EMPTY_LIBRARY: CustomPetLibrarySnapshot = {
  pets: [],
  selectedPetId: null,
};

type PetMutation =
  | 'import'
  | 'disable'
  | `select:${string}`
  | `remove:${string}`;

/**
 * Settings · 外观 · 自定义宠物.
 *
 * The rows below the status line are the PetPacks the user imported; they
 * share one selection. The external pet (克劳德大小姐) is not a PetPack: it
 * runs as its own process behind the client-owned `desktopPet.enabled` flag,
 * so it can be on at the same time as a PetPack. It is the first row, and the
 * status line names whatever is in use across both.
 */
export function CustomPetSettingsSection(props: {
  desktopPetEnabled: boolean;
  onUpdate(
    patch: Parameters<typeof window.vera.settings.update>[0],
  ): Promise<UpdateAppSettingsResult>;
}) {
  const locale = useUiLocale();
  const preferencesCopy = getSettingsPreferencesCopy(locale);
  const copy = preferencesCopy.pets;
  const general = preferencesCopy.general;
  const sections = preferencesCopy.sections;
  const toast = useToast();
  const mountedRef = useMountedRef();
  const refreshTicketRef = useRef(0);
  const [library, setLibrary] = useState<CustomPetLibrarySnapshot>(EMPTY_LIBRARY);
  const [loading, setLoading] = useState(true);
  const [mutation, setMutation] = useState<PetMutation | null>(null);
  // `undefined` means the state has not been read; the row then shows no
  // run-state line rather than guessing.
  const [externalStatus, setExternalStatus] = useState<DesktopPetStatus | undefined>(undefined);
  const [externalBusy, setExternalBusy] = useState(false);

  const refreshLibrary = useCallback(async (options?: {
    showLoading?: boolean;
    reportError?: boolean;
  }) => {
    const ticket = ++refreshTicketRef.current;
    if (options?.showLoading && mountedRef.current) setLoading(true);
    try {
      const [pets, selectedPetId] = await Promise.all([
        window.vera.pets.list(),
        window.vera.pets.getSelection(),
      ]);
      if (mountedRef.current && ticket === refreshTicketRef.current) {
        setLibrary(reconcileCustomPetLibrary(pets, selectedPetId));
      }
    } catch (error) {
      if (
        options?.reportError
        && mountedRef.current
        && ticket === refreshTicketRef.current
      ) {
        toast.error(copy.loadFailed, settingsActionErrorMessage(error, locale));
      }
    } finally {
      if (mountedRef.current && ticket === refreshTicketRef.current) {
        setLoading(false);
      }
    }
  }, [copy.loadFailed, locale, mountedRef, toast]);

  useEffect(() => {
    void refreshLibrary({ showLoading: true, reportError: true });
    const unsubscribe = window.vera.pets.subscribeChanges(() => {
      // The event is only an invalidation signal. Re-read both authorities so
      // install/remove/select events from another window converge identically.
      void refreshLibrary();
    });
    return () => {
      refreshTicketRef.current += 1;
      unsubscribe();
    };
  }, [refreshLibrary]);

  const refreshExternalStatus = useCallback(async () => {
    try {
      const next = await window.vera.desktopPet.getStatus();
      if (mountedRef.current) setExternalStatus(next);
    } catch {
      // Unknown state: the switch stays usable from the settings flag alone
      // and the next toggle reads it again.
    }
  }, [mountedRef]);

  useEffect(() => {
    void refreshExternalStatus();
    if (!props.desktopPetEnabled) return;
    // The pet needs a moment to start listening after it is spawned, so the
    // first read can correctly say "not running" and go stale right after.
    const timer = setTimeout(() => void refreshExternalStatus(), 1500);
    return () => clearTimeout(timer);
  }, [refreshExternalStatus, props.desktopPetEnabled]);

  async function setExternalPetEnabled(enabled: boolean): Promise<void> {
    setExternalBusy(true);
    try {
      await props.onUpdate({ desktopPet: { enabled } });
    } catch (error) {
      if (mountedRef.current) {
        toast.error(general.desktopPetFailed, settingsActionErrorMessage(error, locale));
      }
    } finally {
      if (mountedRef.current) setExternalBusy(false);
    }
  }

  async function importPet() {
    refreshTicketRef.current += 1;
    setMutation('import');
    try {
      const result = await window.vera.pets.importLocalDirectory();
      if (!mountedRef.current) return;
      if (!result.ok) {
        if (result.reason !== 'cancelled') {
          toast.error(copy.importFailed, copy.importErrors[result.reason]);
        }
        return;
      }
      // Import and enable remain separate user choices. Installing a pack must
      // never silently replace the pet the user already selected.
      setLibrary((current) => upsertCustomPet(current, result.manifest));
      await refreshLibrary();
    } catch (error) {
      if (mountedRef.current) {
        toast.error(copy.importFailed, settingsActionErrorMessage(error, locale));
      }
    } finally {
      if (mountedRef.current) setMutation(null);
    }
  }

  async function selectPet(petId: string | null) {
    refreshTicketRef.current += 1;
    setMutation(petId === null ? 'disable' : `select:${petId}`);
    try {
      const result = await window.vera.pets.select(petId);
      if (!mountedRef.current) return;
      if (!result.ok) {
        toast.error(copy.selectFailed, copy.selectErrors[result.reason]);
        return;
      }
      setLibrary((current) => reconcileCustomPetLibrary(
        current.pets,
        result.selectedPetId,
      ));
      await refreshLibrary();
    } catch (error) {
      if (mountedRef.current) {
        toast.error(copy.selectFailed, settingsActionErrorMessage(error, locale));
      }
    } finally {
      if (mountedRef.current) setMutation(null);
    }
  }

  async function requestRemovePet(petId: string) {
    const pet = library.pets.find((candidate) => candidate.id === petId);
    if (!pet) return;
    const confirmed = await toast.confirm({
      title: copy.removeTitle(pet.displayName),
      description: copy.removeDescription,
      confirmLabel: copy.confirmRemove,
      cancelLabel: copy.cancel,
      destructive: true,
    });
    if (!confirmed || !mountedRef.current) return;

    refreshTicketRef.current += 1;
    setMutation(`remove:${petId}`);
    try {
      const result = await window.vera.pets.remove(petId);
      if (!mountedRef.current) return;
      if (!result.ok) {
        toast.error(copy.removeFailed, copy.removeErrors[result.reason]);
        return;
      }
      setLibrary((current) => removeCustomPet(current, petId));
      await refreshLibrary();
    } catch (error) {
      if (mountedRef.current) {
        toast.error(copy.removeFailed, settingsActionErrorMessage(error, locale));
      }
    } finally {
      if (mountedRef.current) setMutation(null);
    }
  }

  const selectedPet = library.pets.find((pet) => pet.id === library.selectedPetId);
  const actionDisabled = loading || mutation !== null;

  // Only a positive "no known install" disables the external pet's switch. An
  // unreadable status leaves it usable from the settings flag alone.
  const externalMissing = externalStatus !== undefined && externalStatus.dir === null;
  const activePetNames = [
    ...(selectedPet ? [selectedPet.displayName] : []),
    ...(props.desktopPetEnabled ? [copy.externalName] : []),
  ];
  // The run state is only worth the helper line while the pet is switched on;
  // otherwise the line says what the pet is.
  const externalRunState = !props.desktopPetEnabled || externalStatus === undefined
    ? ''
    : externalStatus.running
      ? externalStatus.external
        ? `${general.desktopPetRunning}${general.desktopPetExternal}`
        : general.desktopPetRunning
      : general.desktopPetStopped;
  const externalDescription = externalMissing
    ? general.desktopPetMissing
    : externalRunState || copy.externalHelp;

  /** "关闭宠物" means every pet: the external one first, then the PetPack. */
  async function disablePets() {
    if (props.desktopPetEnabled) await setExternalPetEnabled(false);
    if (library.selectedPetId !== null) await selectPet(null);
  }

  return (
    <SettingsSection
      title={sections.pets}
      description={sections.petsHelp}
      action={(
        <Button
          variant="secondary"
          size="sm"
          isDisabled={actionDisabled}
          onClick={() => void importPet()}
          label={mutation === 'import' ? copy.importing : copy.import}
        />
      )}
    >
      <SettingsRow
        label={copy.status}
        description={loading
          ? copy.loading
          : activePetNames.length > 0
            ? copy.activePet(activePetNames)
            : copy.disabled}
        end={loading ? undefined : activePetNames.length > 0 ? (
          <Button
            variant="secondary"
            size="sm"
            isDisabled={actionDisabled || externalBusy}
            onClick={() => void disablePets()}
            label={mutation === 'disable' || externalBusy ? copy.disabling : copy.disable}
          />
        ) : (
          <Badge variant="neutral" label={copy.disabled} />
        )}
      />

      <SettingsRow
        label={copy.externalName}
        description={externalDescription}
        end={(
          <Switch
            label={copy.externalName}
            isLabelHidden
            value={props.desktopPetEnabled}
            isDisabled={externalMissing || externalBusy}
            changeAction={setExternalPetEnabled}
          />
        )}
      />

      {loading && library.pets.length === 0 ? (
        <EmptyState isCompact title={copy.loading} />
      ) : null}

      {!loading && library.pets.length === 0 ? (
        <EmptyState isCompact title={copy.empty} description={copy.emptyHelp} />
      ) : null}

      {library.pets.map((pet) => {
        const isSelected = pet.id === library.selectedPetId;
        const isSelecting = mutation === `select:${pet.id}`;
        const isRemoving = mutation === `remove:${pet.id}`;
        return (
          <SettingsRow
            key={pet.id}
            label={pet.displayName}
            description={pet.description ? `${pet.description} · ${pet.id}` : pet.id}
            end={(
              <>
                {isSelected ? (
                  <Badge variant="neutral" label={copy.selected} />
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    isDisabled={actionDisabled}
                    onClick={() => void selectPet(pet.id)}
                    label={isSelecting ? copy.selecting : copy.select}
                  />
                )}
                <Button
                  variant="destructive"
                  size="sm"
                  isDisabled={actionDisabled}
                  onClick={() => void requestRemovePet(pet.id)}
                  label={isRemoving ? copy.removing : copy.remove}
                />
              </>
            )}
          />
        );
      })}
    </SettingsSection>
  );
}
