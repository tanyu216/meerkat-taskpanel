/**
 * One bag of repositories over one connection.
 *
 * `src/core/commands` receives this and nothing else, which is what keeps the
 * command layer from reaching for `db` directly and (say) forgetting to map a
 * SQLite error.
 */

import { createActivitiesRepository } from "./activities.mjs";
import { createAgentSessionsRepository } from "./agent-sessions.mjs";
import { createAttachmentsRepository } from "./attachments.mjs";
import { createCommentsRepository } from "./comments.mjs";
import { createDictionaryRepository } from "./dictionary.mjs";
import { createIntakeRepository } from "./intake.mjs";
import { createLabelsRepository } from "./labels.mjs";
import { createLlmRoutingRepository } from "./llm-routing.mjs";
import { createProjectsRepository } from "./projects.mjs";
import { createRelationsRepository } from "./relations.mjs";
import { createReportsRepository } from "./reports.mjs";
import { createSupplementsRepository } from "./supplements.mjs";
import { createTasksRepository } from "./tasks.mjs";

/**
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createRepositories(db) {
  return {
    projects: createProjectsRepository(db),
    tasks: createTasksRepository(db),
    relations: createRelationsRepository(db),
    comments: createCommentsRepository(db),
    reports: createReportsRepository(db),
    dictionary: createDictionaryRepository(db),
    labels: createLabelsRepository(db),
    sessions: createAgentSessionsRepository(db),
    supplements: createSupplementsRepository(db),
    attachments: createAttachmentsRepository(db),
    activities: createActivitiesRepository(db),
    intake: createIntakeRepository(db),
    llmRouting: createLlmRoutingRepository(db),
  };
}

export {
  createActivitiesRepository,
  createAgentSessionsRepository,
  createAttachmentsRepository,
  createCommentsRepository,
  createDictionaryRepository,
  createIntakeRepository,
  createLabelsRepository,
  createLlmRoutingRepository,
  createProjectsRepository,
  createRelationsRepository,
  createReportsRepository,
  createSupplementsRepository,
  createTasksRepository,
};
