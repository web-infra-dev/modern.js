/// <reference types="node" />
import type * as scandir from '../../../../@nodelib/fs.scandir/out';
export declare type Entry = scandir.Entry;
export declare type Errno = NodeJS.ErrnoException;
export interface QueueItem {
    directory: string;
    base?: string;
}
