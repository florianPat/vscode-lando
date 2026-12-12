/**
 * Lando Task Provider
 *
 * Offers every tooling command of every detected Lando app as a VS Code task
 * (type `lando`), so tooling runs from "Run Task", from tasks.json and as a
 * preLaunchTask.
 *
 * @module landoTaskProvider
 */

import * as vscode from 'vscode';
import { LandoApp } from './landoAppDetector';
import { getLandoAvailableTooling } from './helpers/lando';
import { mergeTooling } from './editorIntegration';

export const LANDO_TASK_TYPE = 'lando';

export interface LandoTaskDefinition extends vscode.TaskDefinition {
  command: string;
  args?: string[];
  /** Name of the Lando app; needed only when a folder holds several */
  app?: string;
}

export class LandoTaskProvider implements vscode.TaskProvider {
  constructor(
    private readonly getApps: () => LandoApp[],
    private readonly outputChannel: vscode.OutputChannel
  ) {}

  async provideTasks(): Promise<vscode.Task[]> {
    const apps = this.getApps();
    const tasks: vscode.Task[] = [];
    for (const app of apps) {
      const provided = await getLandoAvailableTooling(app.rootPath, this.outputChannel);
      const sameFolder = apps.filter(a => a.workspaceFolder === app.workspaceFolder).length > 1;
      for (const tool of mergeTooling(app.tooling ?? [], provided)) {
        const definition: LandoTaskDefinition = { type: LANDO_TASK_TYPE, command: tool.name };
        if (sameFolder) {
          definition.app = app.name;
        }
        tasks.push(this.createTask(definition, app, tool.description));
      }
    }
    return tasks;
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const definition = task.definition as LandoTaskDefinition;
    if (!definition.command) {
      return undefined;
    }
    const folder = typeof task.scope === 'object' ? task.scope : undefined;
    const app = this.getApps().find(
      a => (!folder || a.workspaceFolder.uri.toString() === folder.uri.toString()) && (!definition.app || a.name === definition.app)
    );
    return app ? this.createTask(definition, app) : undefined;
  }

  private createTask(definition: LandoTaskDefinition, app: LandoApp, detail?: string): vscode.Task {
    const name = definition.app ? `${definition.app}: ${definition.command}` : definition.command;
    const task = new vscode.Task(
      definition,
      app.workspaceFolder,
      name,
      LANDO_TASK_TYPE,
      // A shell picks up the user's PATH, where installers usually put lando.
      new vscode.ShellExecution('lando', [definition.command, ...(definition.args ?? [])], { cwd: app.rootPath })
    );
    task.detail = detail;
    return task;
  }
}
