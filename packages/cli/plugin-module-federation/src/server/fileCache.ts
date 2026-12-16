import { lstat, readFile } from 'node:fs/promises';
import { SizeLimitedCache } from '@module-federation/bridge-react/size-limited-cache';

export interface FileResult {
  content: string;
  lastModified: number;
  size?: number;
}

export class FileCache {
  private cache: SizeLimitedCache<string, FileResult>;

  constructor(maxSize = 200 * 1024 * 1024) {
    this.cache = new SizeLimitedCache({ maxSize });
  }

  async getFile(filepath: string): Promise<FileResult | null> {
    try {
      const stat = await lstat(filepath);
      if (!stat.isFile()) return null;
      const currentModified = stat.mtimeMs;
      const cachedEntry = this.cache.get(filepath);
      if (
        cachedEntry &&
        currentModified === cachedEntry.lastModified &&
        (cachedEntry.size === undefined || stat.size === cachedEntry.size)
      ) {
        return {
          content: cachedEntry.content,
          lastModified: cachedEntry.lastModified,
        };
      }

      const content = await readFile(filepath, 'utf-8');
      const newEntry: FileResult = {
        content,
        lastModified: currentModified,
        size: stat.size,
      };
      this.cache.set(filepath, newEntry, {
        size: stat.size || content.length,
      });
      return { content, lastModified: currentModified };
    } catch {
      return null;
    }
  }
}

export const fileCache = new FileCache();
