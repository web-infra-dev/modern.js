import { ts } from './compiler.mjs';
const F = ts.SymbolFlags;
export function sorted(entries) {
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
function literals(type) {
  const values = [];
  for (const part of type.isUnion() ? type.types : [type]) {
    if (part.flags & ts.TypeFlags.EnumLiteral) return;
    if (part.isStringLiteral() || part.isNumberLiteral())
      values.push(part.value);
    else if (part.flags & ts.TypeFlags.BooleanLiteral)
      values.push(part.intrinsicName === 'true');
    else return;
  }
  return values.sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'),
  );
}
function members(type, checker, properties) {
  const result = [];
  for (const p of checker.getPropertiesOfType(type)) {
    const decl = p.valueDeclaration ?? p.declarations?.[0];
    if (
      !decl ||
      p.name.startsWith('__@') ||
      (decl.name && ts.isPrivateIdentifier(decl.name))
    )
      continue;
    const mods = ts.getCombinedModifierFlags(decl);
    if (mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))
      continue;
    const item = {};
    if (p.flags & F.Optional) item.optional = true;
    if (
      ts.getCheckFlags(p) & ts.CheckFlags.Readonly ||
      mods & ts.ModifierFlags.Readonly ||
      (p.flags & F.GetAccessor && !(p.flags & F.SetAccessor))
    )
      item.readonly = true;
    if (properties) {
      const t = checker.getTypeOfSymbolAtLocation(p, decl);
      if (item.optional && t.isUnion()) {
        const parts = t.types.filter(x => !(x.flags & ts.TypeFlags.Undefined));
        if (parts.every(x => literals(x)))
          item.literals = parts.flatMap(x => literals(x)).sort();
      } else item.literals = literals(t);
    } else item.kind = p.flags & F.Method ? 'method' : 'property';
    result.push([p.name, item]);
  }
  return sorted(result);
}
function completeBases(checker, type, seen = new Set()) {
  if (seen.has(type)) return true;
  seen.add(type);
  for (const decl of type.symbol?.declarations ?? []) {
    for (const clause of decl.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const base of clause.types) {
        const parent = checker.getTypeAtLocation(base);
        if (
          parent.flags & ts.TypeFlags.Any ||
          !completeBases(checker, parent, seen)
        )
          return false;
      }
    }
  }
  return true;
}
// Expand tuple rest parameters so (...args: [string]) and (x: string)
// describe the same call. Generic variadic tuples have no proven minimum.
function signatureShape(checker, signature) {
  const optional = [];
  for (const parameter of signature.parameters) {
    const decl = parameter.valueDeclaration;
    if (!decl) return;
    const type = checker.getTypeOfSymbolAtLocation(parameter, decl);
    if (decl.dotDotDotToken && checker.isTupleType(type)) {
      const flags = type.target.elementFlags;
      if (flags.some(f => f & ts.ElementFlags.Variadic)) return;
      optional.push(...flags.map(f => !(f & ts.ElementFlags.Required)));
    } else {
      if (decl.dotDotDotToken && type.flags & ts.TypeFlags.TypeParameter)
        return;
      const acceptsVoid = (type.isUnion() ? type.types : [type]).some(
        t => t.flags & ts.TypeFlags.Void,
      );
      optional.push(
        Boolean(
          decl.questionToken ||
          decl.initializer ||
          decl.dotDotDotToken ||
          acceptsVoid,
        ),
      );
    }
  }
  const min = optional.lastIndexOf(false) + 1;
  return { optional: optional.map((canOmit, i) => canOmit && i >= min), min };
}
// getExportsOfModule returns the original class/function for a star export.
// Its symbol alone cannot distinguish "export *" from "export type *".
function runtimePath(checker, module, name, seen = new Set()) {
  if (seen.has(module)) return false;
  seen.add(module);
  const direct = module.exports?.get(name);
  if (direct) return !checker.getTypeOnlyAliasDeclaration(direct);
  for (const decl of module.declarations ?? []) {
    for (const statement of decl.statements ?? []) {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.isTypeOnly ||
        statement.exportClause ||
        !statement.moduleSpecifier
      )
        continue;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      if (target && runtimePath(checker, target, name, seen)) return true;
    }
  }
  return false;
}
export function walk(checker, module, directory) {
  const entries = [];
  for (const exported of checker.getExportsOfModule(module)) {
    const alias = exported.flags & F.Alias;
    const symbol = alias ? checker.getAliasedSymbol(exported) : exported;
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (!decl) {
      entries.push([exported.name, { unknown: true }]);
      continue;
    }
    const path = decl.getSourceFile().fileName;
    const value =
      Boolean(symbol.flags & F.Value) &&
      runtimePath(checker, module, exported.escapedName);
    const origin =
      path.includes('/node_modules/') || path.includes('/compiled/')
        ? 'external'
        : path.startsWith(directory + '/')
          ? 'local'
          : 'workspace';
    const info = {
      kind: value ? (symbol.flags & F.Type ? 'both' : 'value') : 'type',
      origin,
    };
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    const runtime = checker.getTypeOfSymbolAtLocation(symbol, decl);
    if (symbol.flags & F.Class && completeBases(checker, type)) {
      info.instance = members(type, checker, false);
      info.static = members(runtime, checker, false);
      delete info.static.prototype;
    } else if (
      symbol.flags & (F.Interface | F.TypeAlias | F.Variable) ||
      ts.isExportAssignment(decl)
    ) {
      const shape = symbol.flags & (F.Interface | F.TypeAlias) ? type : runtime;
      if (symbol.flags & F.TypeAlias) info.literals = literals(type);
      // Inspect one level only. A conditional, intersection or mapped type may
      // lose apparent members when a dependency cannot be resolved.
      if (
        shape.flags & ts.TypeFlags.Object &&
        !(shape.objectFlags & ts.ObjectFlags.Mapped) &&
        !checker.isArrayType(shape) &&
        !checker.isTupleType(shape) &&
        completeBases(checker, shape)
      ) {
        info.properties = members(shape, checker, true);
        if (checker.getIndexInfosOfType(shape).length) info.indexed = true;
      }
    }
    if (symbol.flags & (F.NamespaceModule | F.ValueModule | F.Enum)) {
      info.members = checker
        .getExportsOfModule(symbol)
        .map(s => s.name)
        .sort();
    }
    const calls = (value ? runtime : type).getCallSignatures();
    if (calls.length) {
      info.callable = true;
      const shapes = calls.map(signature => signatureShape(checker, signature));
      if (shapes.every(Boolean)) {
        info.min = Math.min(...shapes.map(s => s.min));
        if (shapes.length === 1) info.optional = shapes[0].optional;
      }
    }
    entries.push([exported.name, info]);
  }
  return sorted(entries);
}
