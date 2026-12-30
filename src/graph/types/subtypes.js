/** Methods that a call can reach because the value may be of a more specific type than the one in the code. */
import { posix } from "node:path";
import { ensureMapSet } from "../../util/id.js";
import { isTestPath } from "../../util/paths.js";

/** Past this, an interface such as "has a String method" says nothing about who is called. */
const MAX_TARGETS = 24;

export class Subtypes {
    constructor(repository, evaluator) {
        this.repository = repository;
        this.evaluator = evaluator;
        this.children = new Map();
        this.withMethods = new Map();
        const wholes = repository.classes().filter((node) => repository.whole(node) === node);
        for (const node of wholes) this.addExplicitParents(node);
        for (const node of wholes) {
            if (node.kind === "interface" && repository.file(node.path).language.isStructural)
                for (const type of this.satisfying(node)) ensureMapSet(this.children, node.id).add(type);
        }
    }

    addExplicitParents(node) {
        for (const parent of this.evaluator.parents(node))
            if (parent?.node && parent.node !== node) ensureMapSet(this.children, parent.node.id).add(node);
    }

    /** In Go, a type satisfies an interface by having its methods. Many interfaces can ask for the same ones. */
    satisfying(node) {
        const required = new Map(this.methods(node, new Set()).map((method) => [method.name, this.shape(method)])),
            key = JSON.stringify([...required].sort());
        if (!this.withMethods.has(key)) this.withMethods.set(key, this.having(required));
        const found = this.withMethods.get(key);
        return found.length <= MAX_TARGETS
            ? found
            : found.filter((type) => posix.dirname(type.path) === posix.dirname(node.path));
    }

    /** The types with methods of these names and shapes, including structs promoting methods via embedded types. */
    having(required) {
        const types = new Set();
        const queue = [];
        for (const name of required.keys()) {
            for (const home of this.evaluator.withHome(name).keys()) {
                if (!home || types.has(home)) continue;
                types.add(home);
                queue.push(home);
            }
        }
        for (let i = 0; i < queue.length; i++) {
            for (const child of this.children.get(queue[i].id) ?? []) {
                if (types.has(child)) continue;
                types.add(child);
                queue.push(child);
            }
        }
        return [...types]
            .filter((home) => home.kind !== "interface")
            .filter((type) =>
                [...required].every(([name, shape]) => {
                    const method = this.evaluator.memberOfClass({ node: type }, name)?.node;
                    return (
                        method?.kind === "method" &&
                        this.shape(method).every(
                            (types, i) =>
                                types.length === shape[i].length &&
                                types.every((id, j) => id === null || shape[i][j] === null || id === shape[i][j]),
                        )
                    );
                }),
            );
    }

    /**
     * The types of the parameters and of the results: "" for one from outside, and null for one that is not known, such
     * as a type parameter.
     */
    shape(method) {
        const { evaluator } = this,
            { file, params = [], type } = evaluator.facts(method),
            result = evaluator.evaluate(file, type);
        const id = (of) => (evaluator.unaliased(of)?.node ?? of?.node)?.id ?? (of?.isOutside ? "" : null);
        return [
            params.map((term) => id(evaluator.evaluate(file, term))),
            type === undefined ? [] : (result?.tuple ?? [result]).map(id),
        ];
    }

    methods(node, seen) {
        if (seen.has(node)) return [];
        seen.add(node);
        const inherited = this.evaluator
            .parents(node)
            .flatMap((parent) => (parent?.node ? this.methods(parent.node, seen) : []));
        return [...this.repository.members(node).filter((m) => m.kind === "method"), ...inherited];
    }

    /** Whether subclasses can replace a member. Where that must be said, a parent can have said it. */
    isOpen({ node: member, receiver }) {
        if (!this.repository.file(receiver.node.path).language.hasVirtual) return true;
        if (!receiver.isInstance) return false; // `Base::run()`
        const isVirtual = ({ virtual }) => virtual?.includes(member.name);
        return Boolean(
            this.evaluator.inherited(
                receiver,
                (type) =>
                    this.repository.parts(type.node).some((part) => isVirtual(this.evaluator.facts(part) ?? {})) ||
                    undefined,
            ),
        );
    }

    /** What a class has for an interface from its base class: `class Books : Store, IStore {}`. */
    fromBase(type, name) {
        const owner = this.evaluator.definitionOf(type, name)?.owner;
        return owner && owner.node.kind !== "interface" ? this.evaluator.membersOf(owner, name, true) : [];
    }

    /**
     * The overrides that a call of a member can reach, except the member itself. `overloads` are the ones that the call
     * means.
     */
    overrides(value, overloads, count, caller) {
        if (!this.isOpen(value)) return [];
        const { node: member, receiver, given } = value,
            { choosesByTypes, replaces, runsAlone } = this.repository.file(receiver.node.path).language;
        const canReplace = (method) => {
            const of = this.evaluator.facts(method).replaces;
            return !replaces || of === "class" || (of !== "nothing" && receiver.node.kind === "interface");
        };
        const targets = new Set(),
            queue = [receiver.node],
            seen = new Set(queue);
        for (const type of queue) {
            for (const child of this.children.get(type.id) ?? []) {
                if (seen.has(child)) continue;
                seen.add(child);
                queue.push(child);
                const type = { node: child, isInstance: !this.evaluator.isStatic(member) },
                    own = this.evaluator.membersOf(type, member.name, true);
                const methods = (
                    own.length || receiver.node.kind !== "interface" ? own : this.fromBase(type, member.name)
                ).filter(canReplace);
                const replacing = choosesByTypes
                    ? overloads.flatMap((one) => this.evaluator.choice.withParametersOf(one, methods))
                    : methods.filter(
                          (method) => count === undefined || this.evaluator.choice.accepts(method, count, given),
                      );
                for (const method of replacing) if (method !== member) targets.add(method);
            }
        }
        const isSeen = ({ path }) => path === caller || (isTestPath(caller) ? !runsAlone?.(path) : !isTestPath(path));
        const inProduct = [...targets].filter(isSeen);
        return inProduct.length <= MAX_TARGETS ? inProduct : [];
    }
}
