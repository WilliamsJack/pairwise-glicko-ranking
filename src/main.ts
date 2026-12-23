import type { TAbstractFile } from 'obsidian';
import { Notice, Plugin, TFile } from 'obsidian';

import { resetNoteRating } from './commands/ResetNoteRating';
import { reconcileCohortPlayersWithFiles } from './domain/cohort/CohortIntegrity';
import { resolveFilesForCohort } from './domain/cohort/CohortResolver';
import { DEFAULT_REPORT_TEMPLATE } from './domain/report/defaultReportTemplate';
import { generateOrOverwriteExampleTemplate } from './domain/report/generateExampleTemplate';
import { writeSessionReport } from './domain/report/SessionReportWriter';
import {
  computePlaceholders,
  resolveReportFileName,
  resolveTemplate,
} from './domain/report/TemplatePlaceholders';
import type { GlickoSettings } from './settings';
import { effectiveFrontmatterProperties } from './settings';
import GlickoSettingsTab from './settings/SettingsTab';
import { PluginDataStore } from './storage/PluginDataStore';
import type { CohortDefinition, SessionMatchData } from './types';
import ArenaSession from './ui/ArenaSession';
import { CohortPicker } from './ui/CohortPicker';
import { ensureBaseCohortTarget } from './utils/EnsureBaseCohort';
import { ensureFolderCohortPath } from './utils/EnsureFolderCohort';
import { ensureUniqueIds } from './utils/EnsureUniqueIds';
import { refreshCohortRankAndStars } from './utils/FrontmatterStats';
import { debugWarn, setDebugLogging } from './utils/logger';

export default class GlickoPlugin extends Plugin {
  dataStore!: PluginDataStore;
  settings!: GlickoSettings;
  private settingTab!: GlickoSettingsTab;

  private currentSession?: ArenaSession;

  async onload() {
    this.dataStore = new PluginDataStore(this);
    await this.dataStore.load();
    this.settings = this.dataStore.settings;
    setDebugLogging(this.settings.debugLogging);

    this.addRibbonIcon('trophy', 'Start Glicko rating session', async () => {
      await this.selectCohortAndStart();
    });

    this.addCommand({
      id: 'glicko-start-session',
      name: 'Start rating session',
      icon: 'trophy',
      callback: async () => {
        await this.selectCohortAndStart();
      },
    });

    this.addCommand({
      id: 'glicko-end-session',
      name: 'End current session',
      icon: 'flag',
      checkCallback: (checking) => {
        const has = !!this.currentSession;
        if (!checking && has) void this.endSession();
        return has;
      },
    });

    this.addCommand({
      id: 'glicko-reset-note-rating',
      name: 'Reset rating for active note',
      icon: 'rotate-ccw',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) void resetNoteRating(this.app, this.dataStore, this.settings, file);
        return true;
      },
    });

    this.addCommand({
      id: 'glicko-generate-report-template',
      name: 'Generate example report template',
      icon: 'file-plus',
      callback: async () => {
        try {
          const file = await generateOrOverwriteExampleTemplate(this.app, {
            filePath: this.settings.sessionReport.reportTemplatePath,
            templatesFolderPath:
              this.settings.templatesFolderPath || this.settings.sessionReport.folderPath || '',
          });
          if (!file) return;

          this.settings.sessionReport.reportTemplatePath = file.path;
          await this.saveSettings();
          const leaf = this.app.workspace.getLeaf('tab');
          await leaf.openFile(file);
          new Notice('Report template created and set as default.');
        } catch (e) {
          console.error('[Glicko] Failed to generate example template', e);
          new Notice('Failed to generate example template.');
        }
      },
    });

    this.registerEvent(
      this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.currentSession?.onFileRenamed(oldPath, file);
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on('delete', (file: TAbstractFile) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.currentSession?.onFileDeleted(file.path);
        }
      }),
    );

    this.settingTab = new GlickoSettingsTab(this.app, this);
    this.addSettingTab(this.settingTab);
  }

  onunload(): void {
    void this.endSession({ forUnload: true });
    void this.dataStore.saveAllImmediate();
  }

  async saveSettings() {
    setDebugLogging(this.settings.debugLogging);
    await this.dataStore.saveSettings();
  }

  private async selectCohortAndStart() {
    const picker = new CohortPicker(this.app, this);
    const def = await picker.openAndGetSelection();
    if (!def) return;
    await this.startSessionForDef(def);
  }

  public async startSessionForDef(def: CohortDefinition): Promise<void> {
    try {
      let cur: CohortDefinition | undefined = def;

      // Recover folder for folder-based cohorts if missing
      cur = await ensureFolderCohortPath(this.app, this.dataStore, cur);
      if (!cur) return;

      // Recover base/view for base-based cohorts if missing
      cur = await ensureBaseCohortTarget(this.app, this.dataStore, cur);
      if (!cur) return;

      const files = await resolveFilesForCohort(this.app, cur, {
        excludeFolderPath: this.settings.templatesFolderPath,
      });

      if (files.length < 2) {
        new Notice('Need at least two Markdown notes to compare.');
        return;
      }

      if (!this.dataStore.getCohortDef(cur.key)) {
        this.dataStore.upsertCohortDef(cur);
        await this.dataStore.saveStore();
      }

      await this.startSessionForCohort(cur, files, { saveDef: false });
    } finally {
      // Refresh the declarative settings tab so the Cohorts list is current.
      this.settingTab.update();
    }
  }

  private async startSessionForCohort(
    def: CohortDefinition,
    files: TFile[],
    _opts?: { saveDef?: boolean },
  ) {
    await this.endSession();

    const ok = await ensureUniqueIds(this.app, files, this.settings.idPropertyName);
    if (!ok) return;

    this.currentSession = new ArenaSession(this.app, this, def.key, files);

    // Await the UI start so the currently displayed notes have IDs if needed
    await this.currentSession.start();

    this.dataStore.setLastUsedCohortKey(def.key);
    void this.dataStore.saveStore();

    // Run cohort integrity scan after start()
    void reconcileCohortPlayersWithFiles(
      this.app,
      this.dataStore,
      def.key,
      files,
      this.settings.idPropertyName,
    ).catch((e) => {
      debugWarn('Cohort integrity reconciliation failed', e);
    });
  }

  public async endSession(opts?: { forUnload?: boolean }) {
    if (!this.currentSession) return;

    const session = this.currentSession;
    const cohortKey = session.getCohortKey();

    // Capture session data BEFORE end() clears the undo stack
    let sessionData: SessionMatchData | undefined;
    if (!opts?.forUnload) {
      sessionData = session.captureSessionData();
    }

    await session.end({ forUnload: !!opts?.forUnload });
    this.currentSession = undefined;

    // On unload, skip cohort-wide frontmatter updates and any additional work
    if (opts?.forUnload) return;

    const def = this.dataStore.getCohortDef(cohortKey);
    const cohort = this.dataStore.store.cohorts[cohortKey];

    // Generate session report if enabled and there were matches
    if (sessionData && sessionData.matches.length > 0 && def) {
      const reportConfig = def.sessionReport;
      if (reportConfig?.enabled) {
        try {
          const cohortLabel = def.label ?? def.key;
          let template: string | undefined;
          const templatePath = reportConfig.reportTemplatePath?.trim();
          if (templatePath) {
            const tFile = this.app.vault.getAbstractFileByPath(templatePath);
            if (tFile instanceof TFile) {
              template = await this.app.vault.read(tFile);
            } else {
              new Notice(
                `Report template not found at '${templatePath}', using built-in template.`,
              );
            }
          }
          const reportNow = new Date();
          const placeholders = computePlaceholders(sessionData, cohort, cohortLabel, reportNow);
          const markdown = resolveTemplate(template ?? DEFAULT_REPORT_TEMPLATE, placeholders);
          const fileName = resolveReportFileName(
            reportConfig.nameTemplate || this.settings.sessionReport.nameTemplate,
            cohortLabel,
            sessionData.matches.length,
            reportNow,
          );
          const reportFile = await writeSessionReport(
            this.app,
            markdown,
            reportConfig.folderPath || this.settings.sessionReport.folderPath,
            fileName,
          );
          const leaf = this.app.workspace.getLeaf('tab');
          await leaf.openFile(reportFile);
          this.app.workspace.setActiveLeaf(leaf, { focus: true });
        } catch (e) {
          console.error('[Glicko] Failed to generate session report', e);
          new Notice('Failed to generate session report. Check the console for details.');
        }
      }
    }

    // After session ends, update rank across the cohort if enabled
    if (!def || !cohort) return;

    const fm = effectiveFrontmatterProperties(
      this.settings.frontmatterProperties,
      def.frontmatterOverrides,
    );
    const files = await resolveFilesForCohort(this.app, def, {
      excludeFolderPath: this.settings.templatesFolderPath,
    });

    refreshCohortRankAndStars(this.app, fm, cohort, files, this.settings.idPropertyName).catch(
      (e) => {
        console.error('[Glicko] Failed to refresh cohort frontmatter', e);
      },
    );
  }
}
