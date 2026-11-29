import picomatch from 'picomatch';
import { CasConflictError } from './store.js';
export function normalizePosixPath(inputPath) {
    const forwardSlashes = inputPath.replace(/\\/g, '/');
    const segments = forwardSlashes.split('/').filter((segment) => segment.length > 0 && segment !== '.');
    return segments.join('/');
}
function parsePattern(pattern) {
    const normalized = normalizePosixPath(pattern);
    const rawSegments = normalized === '.' ? [] : normalized.split('/').filter(Boolean);
    const segments = rawSegments.map((segment) => {
        if (segment === '**')
            return { kind: 'globstar' };
        if (segment.includes('*') || segment.includes('?') || segment.includes('[')) {
            return { kind: 'star' };
        }
        return { kind: 'literal', value: segment };
    });
    const trailing = segments[segments.length - 1];
    const globstarIndex = segments.findIndex((segment) => segment.kind === 'globstar');
    const prefixEnd = globstarIndex === -1 ? segments.length : globstarIndex;
    return {
        original: normalized,
        segments,
        globstarIndex,
        trailingStar: trailing?.kind === 'star',
        trailingGlobstar: trailing?.kind === 'globstar',
        prefix: segments.slice(0, prefixEnd).map((segment) => segment.kind === 'literal' ? segment.value : '*'),
    };
}
function isConcrete(pattern) {
    return pattern.segments.every((segment) => segment.kind === 'literal');
}
function literalPrefixIsPathPrefix(prefix, candidate) {
    return prefix.every((segment, index) => {
        const other = candidate[index];
        return other !== undefined && (segment === '*' || other === '*' || segment === other);
    });
}
function nestedLiteralPath(pattern, candidate) {
    if (pattern.globstarIndex < 0)
        return false;
    const before = pattern.prefix;
    const after = pattern.segments.slice(pattern.globstarIndex + 1);
    if (!literalPrefixIsPathPrefix(before, candidate))
        return false;
    if (after.length === 0)
        return candidate.length >= before.length;
    if (candidate.length < before.length + after.length)
        return false;
    return after.every((segment, index) => {
        const value = candidate[candidate.length - after.length + index];
        return segment.kind === 'star'
            || (segment.kind === 'literal' && value !== '*' && segment.value === value);
    });
}
function globstarCanContainConcrete(pattern, concrete) {
    if (pattern.globstarIndex < 0 || !isConcrete(concrete))
        return false;
    const globstarPosition = pattern.globstarIndex;
    const concreteSegments = concrete.segments.map((segment) => segment.kind === 'literal' ? segment.value : '*');
    if (!literalPrefixIsPathPrefix(pattern.prefix, concreteSegments))
        return false;
    for (let skip = 0; skip + pattern.segments.length - globstarPosition - 1 <= concreteSegments.length; skip += 1) {
        let matches = true;
        for (let index = globstarPosition + 1; index < pattern.segments.length; index += 1) {
            const segment = pattern.segments[index];
            const value = concreteSegments[skip + index - globstarPosition - 1];
            if (value === undefined) {
                matches = false;
                break;
            }
            if (segment.kind === 'literal' && segment.value !== value) {
                matches = false;
                break;
            }
        }
        if (matches)
            return true;
    }
    return false;
}
function matchingTailLengths(pattern, candidate) {
    const lengths = new Set();
    const consumeGlobstar = (patternIndex, candidateIndex) => {
        if (patternIndex >= pattern.segments.length) {
            if (candidateIndex === candidate.length)
                lengths.add(candidate.length);
            return;
        }
        const segment = pattern.segments[patternIndex];
        if (segment.kind === 'globstar') {
            for (let next = candidateIndex; next <= candidate.length; next += 1) {
                consumeGlobstar(patternIndex + 1, next);
            }
            return;
        }
        const value = candidate[candidateIndex];
        if (value === undefined)
            return;
        if (segment.kind === 'literal' && (/[*?]/.test(value) || value === segment.value)) {
            consumeGlobstar(patternIndex + 1, candidateIndex + 1);
            return;
        }
        if (segment.kind === 'star')
            consumeGlobstar(patternIndex + 1, candidateIndex + 1);
    };
    consumeGlobstar(0, 0);
    return [...lengths].sort((left, right) => left - right);
}
function hasWildcard(value) {
    return /[*?[\]{}()]/.test(value);
}
function isStarLike(value) {
    return /^\*[^*/]*$/.test(value);
}
function canShareFileName(left, right, sharedSegments, leftIndex, rightIndex) {
    if (leftIndex >= left.segments.length || rightIndex >= right.segments.length) {
        if (leftIndex >= left.segments.length && rightIndex >= right.segments.length)
            return true;
        if (leftIndex >= left.segments.length && right.globstarIndex >= 0) {
            return right.trailingGlobstar || right.trailingStar;
        }
        if (rightIndex >= right.segments.length && left.globstarIndex >= 0) {
            return left.trailingGlobstar || left.trailingStar;
        }
        return false;
    }
    if (left.segments[leftIndex].kind === 'globstar' || right.segments[rightIndex].kind === 'globstar') {
        return true;
    }
    const leftTail = left.segments.slice(leftIndex);
    const rightTail = right.segments.slice(rightIndex);
    if (leftTail.length === 1 && rightTail.length === 1) {
        const leftName = left.original.split('/').at(-1) ?? '';
        const rightName = right.original.split('/').at(-1) ?? '';
        const leftLiteral = leftTail[0];
        const rightLiteral = rightTail[0];
        if (leftLiteral.kind === 'literal' && rightLiteral.kind === 'literal') {
            return leftLiteral.value === rightLiteral.value;
        }
        if (leftLiteral.kind === 'literal' && rightLiteral.kind === 'star') {
            return picomatch(rightName)(leftLiteral.value)
                && picomatch(leftName)(leftLiteral.value);
        }
        if (rightLiteral.kind === 'literal' && leftLiteral.kind === 'star') {
            return picomatch(leftName)(rightLiteral.value)
                && picomatch(rightName)(rightLiteral.value);
        }
        if (isStarLike(leftName) && isStarLike(rightName)) {
            const leftStar = leftName.slice(1);
            const rightStar = rightName.slice(1);
            if (leftStar.includes('.') && rightStar.includes('.')) {
                const leftExtension = leftStar.slice(leftStar.lastIndexOf('.'));
                const rightExtension = rightStar.slice(rightStar.lastIndexOf('.'));
                if (!hasWildcard(leftExtension) && !hasWildcard(rightExtension)
                    && leftExtension !== rightExtension) {
                    return false;
                }
            }
            return !hasWildcard(leftStar) || !hasWildcard(rightStar)
                || leftStar.includes(rightStar) || rightStar.includes(leftStar);
        }
        return true;
    }
    for (const length of matchingTailLengths(left, sharedSegments)) {
        if (matchingTailLengths(right, sharedSegments).includes(length))
            return true;
    }
    return false;
}
function patternsOverlapImpl(patternA, patternB) {
    const normalizedA = normalizePosixPath(patternA);
    const normalizedB = normalizePosixPath(patternB);
    if (normalizedA === normalizedB)
        return true;
    const left = parsePattern(patternA);
    const right = parsePattern(patternB);
    if (left.original === right.original)
        return true;
    const matcherA = picomatch(left.original);
    const matcherB = picomatch(right.original);
    if (left.trailingStar && right.trailingStar
        && left.prefix.length === right.prefix.length
        && literalPrefixIsPathPrefix(left.prefix, right.prefix)) {
        const leftExtension = left.original.slice(left.original.lastIndexOf('.'));
        const rightExtension = right.original.slice(right.original.lastIndexOf('.'));
        if (!hasWildcard(leftExtension) && !hasWildcard(rightExtension)
            && leftExtension !== rightExtension) {
            return false;
        }
    }
    if (isConcrete(left) && matcherB(left.original))
        return true;
    if (isConcrete(right) && matcherA(right.original))
        return true;
    const leftPrefix = left.prefix;
    const rightPrefix = right.prefix;
    const prefixAofB = leftPrefix.every((segment, index) => {
        const candidate = rightPrefix[index];
        return candidate !== undefined && (segment === '*' || candidate === '*' || segment === candidate);
    });
    const prefixBofA = rightPrefix.every((segment, index) => {
        const candidate = leftPrefix[index];
        return candidate !== undefined && (segment === '*' || candidate === '*' || segment === candidate);
    });
    if (!prefixAofB && !prefixBofA)
        return false;
    if (globstarCanContainConcrete(left, right) || globstarCanContainConcrete(right, left))
        return true;
    if (left.globstarIndex < 0 && nestedLiteralPath(right, left.original.split('/').filter(Boolean)))
        return true;
    if (right.globstarIndex < 0 && nestedLiteralPath(left, right.original.split('/').filter(Boolean)))
        return true;
    if (left.trailingStar || right.trailingStar) {
        const starPattern = left.trailingStar ? left : right;
        const otherPattern = left.trailingStar ? right : left;
        const starLeaf = starPattern.original.split('/').at(-1) ?? '';
        const otherLeaf = otherPattern.original.split('/').at(-1) ?? '';
        const otherContainsWildcard = /[*?[\]{}()]/.test(otherLeaf);
        if (otherContainsWildcard && isStarLike(starLeaf) && starLeaf.includes('.')) {
            const starExtension = starLeaf.slice(starLeaf.lastIndexOf('.'));
            const otherExtension = otherLeaf.includes('.')
                ? otherLeaf.slice(otherLeaf.lastIndexOf('.'))
                : '';
            if (!hasWildcard(starExtension) && !hasWildcard(otherExtension)
                && starExtension !== otherExtension) {
                return false;
            }
        }
    }
    const sharedLength = Math.min(leftPrefix.length, rightPrefix.length);
    const sharedSegments = Array.from({ length: sharedLength }, (_, index) => {
        const leftSegment = left.segments[index];
        const rightSegment = right.segments[index];
        if (leftSegment.kind === 'literal')
            return leftSegment.value;
        if (rightSegment.kind === 'literal')
            return rightSegment.value;
        return '*';
    });
    const leftTailStart = left.globstarIndex === -1
        ? leftPrefix.length
        : left.globstarIndex;
    const rightTailStart = right.globstarIndex === -1
        ? rightPrefix.length
        : right.globstarIndex;
    if (canShareFileName(left, right, sharedSegments, leftTailStart, rightTailStart))
        return true;
    if (left.trailingStar || right.trailingStar) {
        const scopedLeaf = left.trailingStar ? right.original.split('/').at(-1) ?? '' : left.original.split('/').at(-1) ?? '';
        const starLeaf = left.trailingStar ? left.original.split('/').at(-1) ?? '' : right.original.split('/').at(-1) ?? '';
        if (scopedLeaf.includes('.') && isStarLike(starLeaf)) {
            const scopedExtension = scopedLeaf.slice(scopedLeaf.lastIndexOf('.'));
            const starExtension = starLeaf.slice(starLeaf.lastIndexOf('.'));
            if (!hasWildcard(scopedExtension) && !hasWildcard(starExtension)
                && scopedExtension !== starExtension) {
                return false;
            }
        }
    }
    if (left.globstarIndex >= 0 && right.globstarIndex >= 0) {
        const leftLeaf = left.original.split('/').at(-1) ?? '';
        const rightLeaf = right.original.split('/').at(-1) ?? '';
        if (left.trailingGlobstar || right.trailingGlobstar)
            return true;
        if (leftLeaf.includes('.') && rightLeaf.includes('.')
            && isStarLike(leftLeaf) && isStarLike(rightLeaf)) {
            const leftExtension = leftLeaf.slice(leftLeaf.lastIndexOf('.'));
            const rightExtension = rightLeaf.slice(rightLeaf.lastIndexOf('.'));
            if (!hasWildcard(leftExtension) && !hasWildcard(rightExtension)
                && leftExtension !== rightExtension) {
                return false;
            }
        }
        return true;
    }
    if (leftTailStart < left.segments.length && rightTailStart >= right.segments.length) {
        if (left.trailingStar && rightPrefix.length === sharedLength)
            return true;
    }
    if (rightTailStart < right.segments.length && leftTailStart >= left.segments.length) {
        if (right.trailingStar && leftPrefix.length === sharedLength)
            return true;
    }
    if (leftTailStart < left.segments.length && rightTailStart < right.segments.length
        && !left.trailingStar && !right.trailingStar) {
        const leftLeaf = left.original.split('/').at(-1) ?? '';
        const rightLeaf = right.original.split('/').at(-1) ?? '';
        if (leftLeaf.includes('.') && rightLeaf.includes('.')) {
            const leftExtension = leftLeaf.slice(leftLeaf.lastIndexOf('.'));
            const rightExtension = rightLeaf.slice(rightLeaf.lastIndexOf('.'));
            if (!hasWildcard(leftExtension) && !hasWildcard(rightExtension)
                && leftExtension !== rightExtension) {
                return false;
            }
        }
    }
    if (leftPrefix.length === rightPrefix.length && leftPrefix.length === left.segments.length
        && rightPrefix.length === right.segments.length) {
        return true;
    }
    return false;
}
function patternsOverlap(patternA, patternB) {
    return patternsOverlapImpl(patternA, patternB) && patternsOverlapImpl(patternB, patternA);
}
export function writeScopesOverlap(scopesA, scopesB) {
    for (const scopeA of scopesA) {
        for (const scopeB of scopesB) {
            if (patternsOverlap(scopeA, scopeB))
                return true;
        }
    }
    return false;
}
function findCycle(adjacency) {
    const state = new Map();
    const stack = [];
    let cycle = [];
    const visit = (node) => {
        if (cycle.length > 0)
            return;
        state.set(node, 1);
        stack.push(node);
        for (const next of adjacency.get(node) ?? []) {
            if (state.get(next) === 1) {
                const start = stack.indexOf(next);
                cycle = [...stack.slice(start), next];
                return;
            }
            if (state.get(next) !== 2)
                visit(next);
            if (cycle.length > 0)
                return;
        }
        stack.pop();
        state.set(node, 2);
    };
    for (const node of [...adjacency.keys()].sort()) {
        if (state.get(node) !== 2)
            visit(node);
        if (cycle.length > 0)
            break;
    }
    return cycle;
}
export function validateDag(tasks) {
    const errors = [];
    if (tasks.length === 0) {
        return { valid: false, errors: ['Plan must contain at least one task'] };
    }
    const tasksById = new Map();
    for (const task of tasks) {
        if (tasksById.has(task.id)) {
            errors.push(`Duplicate task id: ${task.id}`);
        }
        else {
            tasksById.set(task.id, task);
        }
        if (task.writeScopes.length === 0) {
            errors.push(`Task ${task.id} must declare at least one writeScope`);
        }
    }
    for (const task of tasks) {
        for (const dependency of task.dependsOn) {
            if (dependency === task.id) {
                errors.push(`Task ${task.id} cannot depend on itself`);
            }
            else if (!tasksById.has(dependency)) {
                errors.push(`Task ${task.id} depends on unknown task: ${dependency}`);
            }
        }
    }
    const adjacency = new Map();
    const indegree = new Map();
    for (const id of tasksById.keys()) {
        adjacency.set(id, []);
        indegree.set(id, 0);
    }
    for (const task of tasksById.values()) {
        for (const dependency of task.dependsOn) {
            if (!tasksById.has(dependency) || dependency === task.id)
                continue;
            adjacency.get(dependency).push(task.id);
            indegree.set(task.id, indegree.get(task.id) + 1);
        }
    }
    const queue = [...tasksById.values()]
        .filter((task) => indegree.get(task.id) === 0)
        .map((task) => task.id)
        .sort();
    const topologicalOrder = [];
    while (queue.length > 0) {
        const current = queue.shift();
        topologicalOrder.push(current);
        for (const next of (adjacency.get(current) ?? []).sort()) {
            const remaining = indegree.get(next) - 1;
            indegree.set(next, remaining);
            if (remaining === 0) {
                queue.push(next);
                queue.sort();
            }
        }
    }
    if (topologicalOrder.length !== tasksById.size) {
        const cycle = findCycle(adjacency);
        errors.push(`Dependency cycle detected: ${cycle.join(' -> ') || 'unknown'}`);
    }
    const taskList = [...tasksById.values()];
    const reachable = new Map();
    for (const task of taskList) {
        const visited = new Set();
        const pending = [...task.dependsOn];
        while (pending.length > 0) {
            const dependency = pending.pop();
            if (visited.has(dependency))
                continue;
            visited.add(dependency);
            for (const parent of tasksById.get(dependency)?.dependsOn ?? [])
                pending.push(parent);
        }
        reachable.set(task.id, visited);
    }
    for (let leftIndex = 0; leftIndex < taskList.length; leftIndex += 1) {
        const left = taskList[leftIndex];
        for (let rightIndex = leftIndex + 1; rightIndex < taskList.length; rightIndex += 1) {
            const right = taskList[rightIndex];
            if (reachable.get(left.id).has(right.id) || reachable.get(right.id).has(left.id))
                continue;
            if (writeScopesOverlap(left.writeScopes, right.writeScopes)) {
                errors.push(`Task ${left.id} and task ${right.id} have overlapping writeScopes: `
                    + `[${left.writeScopes.join(', ')}] vs [${right.writeScopes.join(', ')}]`);
            }
        }
    }
    if (errors.length > 0)
        return { valid: false, errors };
    return { valid: true, topologicalOrder };
}
export function getReadyTasks(ledger) {
    return Object.values(ledger.tasks)
        .filter((task) => task.status === 'PENDING' || task.status === 'READY')
        .filter((task) => task.dependsOn.every((dependency) => ledger.tasks[dependency]?.status === 'DONE'))
        .sort((left, right) => left.id.localeCompare(right.id));
}
const ACTIVE_STATUSES = new Set(['IN_PROGRESS', 'VERIFYING', 'REVISING', 'MERGING']);
export async function claimReadyTasks(store, maxConcurrency, maxCasRetries = 3) {
    for (let attempt = 0; attempt < maxCasRetries; attempt += 1) {
        const ledger = await store.readLedger();
        const activeScopes = Object.values(ledger.tasks)
            .filter((task) => ACTIVE_STATUSES.has(task.status))
            .flatMap((task) => task.writeScopes);
        const activeCount = Object.values(ledger.tasks)
            .filter((task) => ACTIVE_STATUSES.has(task.status)).length;
        const slots = Math.max(0, maxConcurrency - activeCount);
        if (slots === 0)
            return [];
        const selected = [];
        const selectedScopes = [];
        for (const task of getReadyTasks(ledger)) {
            if (selected.length >= slots)
                break;
            if (writeScopesOverlap(activeScopes, task.writeScopes))
                continue;
            if (writeScopesOverlap(selectedScopes, task.writeScopes))
                continue;
            selected.push(task);
            selectedScopes.push(...task.writeScopes);
        }
        if (selected.length === 0)
            return [];
        const selectedIds = new Set(selected.map((task) => task.id));
        const updatedAt = new Date().toISOString();
        try {
            await store.updateLedgerCas(ledger.version, (draft) => {
                for (const task of Object.values(draft.tasks)) {
                    if (selectedIds.has(task.id)) {
                        task.status = 'IN_PROGRESS';
                        task.updatedAt = updatedAt;
                    }
                }
            });
            return selected.map((task) => ({ ...task, status: 'IN_PROGRESS', updatedAt }));
        }
        catch (error) {
            if (error instanceof CasConflictError && attempt < maxCasRetries - 1)
                continue;
            throw error;
        }
    }
    return [];
}
//# sourceMappingURL=dag.js.map