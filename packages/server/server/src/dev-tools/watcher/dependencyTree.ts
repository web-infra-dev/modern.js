import path from 'node:path';
import { Minimatch } from 'minimatch';
import { isPathInsideDirectory } from '../../helpers/utils';

const hiddenDirectory = '**/.*/**';

export const defaultIgnores = [
  '**/coverage/**',
  '**/node_modules/**',
  hiddenDirectory,
  '**/*.d.ts',
  '**/*.log',
];

export interface DependencyTreeOptions {
  root: string;
  ignore?: string[];
}

export interface TreeNode {
  module: NodeModule;
  parent: Set<TreeNode>;
  children: Set<TreeNode>;
}

/**
 * `require.cache` already is a dependency tree, however require cache's
 * `module.parent` is the module that first required. so we have to implement
 *  a new tree which revisit the cache tree to find all parent node
 */
export class DependencyTree {
  private readonly tree: Map<string, TreeNode>;

  // Compiled once. `update()` tests every path of `require.cache` against
  // these rules, and compiling a glob costs far more than matching it.
  private readonly ignore: Minimatch[];

  private readonly mockPathFromCommonRoot: string;

  constructor(
    private readonly appRoot: string,
    private readonly mockRoot: string,
  ) {
    this.tree = new Map<string, TreeNode>();
    this.ignore = defaultIgnores.map(
      rule => new Minimatch(rule, { dot: true }),
    );
    // Only discard the climb out of the app: ../.private/mocks stays .private/mocks.
    this.mockPathFromCommonRoot = path
      .relative(appRoot, mockRoot)
      .split(path.sep)
      .filter(part => part !== '..')
      .join(path.sep);
  }

  public getNode(path: string) {
    return this.tree.get(path);
  }

  /**
   * update dependency tree
   *
   * @param cache
   */
  public update(cache: any) {
    this.tree.clear();

    // insert all module that not ignored
    Object.keys(cache).forEach(path => {
      if (!this.shouldIgnore(path)) {
        const module = cache[path];
        this.tree.set(module.filename, {
          module,
          parent: new Set<TreeNode>(),
          children: new Set<TreeNode>(),
        });
      }
    });

    // update treeNode parent and children
    for (const treeNode of this.tree.values()) {
      const { parent } = treeNode.module;
      const { children } = treeNode.module;

      if (parent && !this.shouldIgnore(parent.filename)) {
        const parentTreeNode = this.tree.get(parent.filename)!;
        if (parentTreeNode) {
          treeNode.parent.add(parentTreeNode);
        }
      }

      children?.forEach(child => {
        if (!this.shouldIgnore(child.filename)) {
          const childTreeNode = this.tree.get(child.filename)!;
          if (childTreeNode) {
            treeNode.children.add(childTreeNode);
            childTreeNode.parent.add(treeNode);
          }
        }
      });
    }
  }

  private shouldIgnore(filename: string): boolean {
    return (
      !filename ||
      this.ignore.some(rule => {
        const candidate =
          rule.pattern === hiddenDirectory
            ? this.pathForHiddenDirectoryRule(filename)
            : filename;
        return rule.match(candidate);
      })
    );
  }

  private pathForHiddenDirectoryRule(filename: string): string {
    if (isPathInsideDirectory(filename, this.appRoot)) {
      return path.relative(this.appRoot, filename);
    }
    if (isPathInsideDirectory(filename, this.mockRoot)) {
      return path.join(
        this.mockPathFromCommonRoot,
        path.relative(this.mockRoot, filename),
      );
    }
    return filename;
  }
}
