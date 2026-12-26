/** Methods that a call can reach because the value may be of a more specific type than the one in the code. */
import { posix } from "node:path";
import { isTestPath } from "../../util/paths.js";

/** Past this, an interface such as "has a String method" says nothing about who is called. */
const MAX_TARGETS = 24;

export class Subtypes {
    constructor(repository, evaluator) {
        this.repository = repository;
        this.evaluator = evaluator;
        this.children = new Map();
        for (const node of repository.classes()) if (repository.whole(node) === node) this.addParents(node);
    }

    add(parent, child) {
        const known = this.children.get(parent.id);
        if (!known) this.children.set(parent.id, new Set([child]));
        else known.add(child);
    }

    addParents(node) {
        for (const parent of this.evaluator.parents(node)) if (parent?.node && parent.node !== node) this.add(parent.node, node);
        if (node.kind === "interface" && this.repository.file(node.path).language.isStructural) for (const type of this.satisfying(node)) this.add(node, type);
    }

    /** In Go, a type satisfies an interface by having its methods. */
    satisfying(node) {
        const required = this.methods(node, new Set()), types = new Set();
        for (const name of required) {
            for (const method of this.repository.named(name)) {
                const home = method.kind === "method" ? this.evaluator.home(method) : null;
                if (home && home.kind !== "interface") types.add(home);
            }
        }
        const found = [...types].filter((type) => required.every((name) => this.evaluator.memberOfClass({ node: type }, name)));
        return found.length <= MAX_TARGETS ? found : found.filter((type) => posix.dirname(type.path) === posix.dirname(node.path));
    }

    methods(node, seen) {
        if (seen.has(node)) return [];
        seen.add(node);
        const inherited = this.evaluator.parents(node).flatMap((parent) => (parent?.node ? this.methods(parent.node, seen) : []));
        return [...new Set([...this.repository.members(node).filter((m) => m.kind === "method").map((m) => m.name), ...inherited])];
    }

    /** Whether subclasses can replace a member. Where that must be said, a parent can have said it. */
    isOpen({ node: member, receiver }) {
        if (!this.repository.file(receiver.node.path).language.hasVirtual) return true;
        if (!receiver.isInstance) return false; // `Base::run()`
        const isVirtual = ({ virtual }) => virtual?.includes(member.name);
        return Boolean(this.evaluator.inherited(receiver, (type) => this.repository.parts(type.node).some((part) => isVirtual(this.evaluator.facts(part) ?? {})) || undefined));
    }

    /** What a class has for an interface from its base class: `class Books : Store, IStore {}`. */
    fromBase(type, name) {
        const owner = this.evaluator.definitionOf(type, name)?.owner;
        return owner && owner.node.kind !== "interface" ? this.evaluator.membersOf(owner, name, true) : [];
    }

    /** The overrides that a call of a member can reach, except the member itself. `overloads` are the ones that the call means. */
    overrides(value, overloads, count, caller) {
        if (!this.isOpen(value)) return [];
        const { node: member, receiver, given } = value, { choosesByTypes, replaces, runsAlone } = this.repository.file(receiver.node.path).language;
        const canReplace = (method) => { const of = this.evaluator.facts(method).replaces; return !replaces || of === "class" || (of !== "nothing" && receiver.node.kind === "interface"); };
        const targets = new Set(), queue = [receiver.node], seen = new Set(queue);
        for (const type of queue) {
            for (const child of this.children.get(type.id) ?? []) {
                if (seen.has(child)) continue;
                seen.add(child);
                queue.push(child);
                const type = { node: child, isInstance: !this.evaluator.isStatic(member) }, own = this.evaluator.membersOf(type, member.name, true);
                const methods = (own.length || receiver.node.kind !== "interface" ? own : this.fromBase(type, member.name)).filter(canReplace);
                const replacing = choosesByTypes ? overloads.flatMap((one) => this.evaluator.choice.withParametersOf(one, methods))
                    : methods.filter((method) => count === undefined || this.evaluator.choice.accepts(method, count, given));
                for (const method of replacing) if (method !== member) targets.add(method);
            }
        }
        const isSeen = ({ path }) => path === caller || (isTestPath(caller) ? !runsAlone?.(path) : !isTestPath(path));
        const inProduct = [...targets].filter(isSeen);
        return inProduct.length <= MAX_TARGETS ? inProduct : [];
    }
}
