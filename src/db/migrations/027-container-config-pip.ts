import type { Migration } from './index.js';

/**
 * `packages_pip` on `container_configs` — a third install_packages category
 * alongside apt/npm. Python packages (e.g. faster-whisper) installed ad hoc
 * inside a running container via `pip install` are lost on every rebuild:
 * only apt/npm survived because buildAgentGroupImage only knew those two
 * ecosystems. This column lets pip packages persist the same way.
 */
export const migration027: Migration = {
  version: 27,
  name: 'container-config-pip',
  async up(db) {
    await db.exec(`ALTER TABLE container_configs ADD COLUMN packages_pip TEXT NOT NULL DEFAULT '[]';`);
  },
};
