/**
 * Chooses which of several functions with one name a call means: by the number of its arguments, their labels and their
 * types.
 * The options of the languages say how much of that counts. See `collect.js` for them, and `evaluate.js` for the
 * values.
 */
import { FUNCTION_KINDS, MAX_NESTING, own } from "./evaluate.js";

/** The label of a closure after the parentheses of a call. It goes to the next parameter that takes a function. */
export const TRAILING = "{}";

/**
 * How well a value fits a parameter. Even another type can fit, as something that is converted. A nearer parent fits
 * better.
 */
const FIT = Object.freeze({
    NONE: -100_000,
    OTHER: 0,
    OTHER_OUTSIDE: 100,
    UNKNOWN: 200,
    SUBTYPE: 300,
    INFERRED: 390,
    SAME: 400,
});
const nearer = (steps) => FIT.SUBTYPE + Math.max(0, 50 - steps);
/** What makes a parameter fit a bit worse: that the call has to make a list for it, or a value that can be missing. */
const IN_LIST = 1,
    AS_CONST = 1,
    WITHOUT_ARGS = 1,
    AS_NULLABLE = 5,
    AS_ANYTHING = 1;
/**
 * Whether the parameters of two functions are the same: not even as many, no, likely if there is no other function to
 * choose, and yes.
 */
const SAME = Object.freeze({ NO_SHAPE: 0, NO: 1, LIKELY: 2, YES: 3 });
/** Types that all others belong to. */
const ANY = new Set(["Any", "Object", "object"]);

const isFunction = (value) =>
    Boolean(value.signature || (value.node && !value.isInstance && FUNCTION_KINDS.has(value.node.kind)));
const isSame = (type, other) =>
    type.node ? type.node === other.node : Boolean(other.isOutside) && type.name === other.name;

export class Overloads {
    constructor(evaluator) {
        this.evaluator = evaluator;
        this.others = new Map();
        this.sameness = new Map();
        this.choices = new Map();
    }

    /**
     * The functions that a call can mean, or undefined: those that fit the types of its arguments best, and of these
     * the ones with the fewest parameters.
     */
    fitting(nodes, value, count) {
        const { owner, given } = value;
        if (!given || !nodes.length) return this.choose(nodes, value, count);
        const typeCount = this.evaluator.facts(nodes[0]).file.language.countsTypes ? value.typeCount : null;
        // One call asks this several times: whether each value fits it, what it gives, and what it links to.
        if (!this.choices.has(given.args)) this.choices.set(given.args, []);
        const known = this.choices.get(given.args),
            isSame = (one) =>
                one.owner === owner &&
                one.count === count &&
                one.typeCount === typeCount &&
                one.isSure === given.isSure &&
                one.nodes.length === nodes.length &&
                one.nodes.every((node, i) => node === nodes[i]);
        const same = known.find(isSame);
        if (same) return same.found;
        return this.evaluator.settled(
            () => this.choose(nodes, value, count),
            (found) => known.push({ nodes, owner, count, typeCount, isSure: given.isSure, found }),
        );
    }

    choose(nodes, { owner, given, typeCount }, count) {
        const { evaluator } = this,
            countFor = (node) => count + this.receiverCount(node, owner);
        const isFit = (node) =>
            this.accepts(node, countFor(node), given) && this.acceptsTypes(node, typeCount) && this.isSeen(node, given);
        const fit = nodes.filter((node) => FUNCTION_KINDS.has(node.kind) && isFit(node));
        if (!fit.length) return undefined;
        const { choosesByTypes, hasExactTypes, isConst, isVisible } = evaluator.facts(fit[0]).file.language;
        if (!choosesByTypes || (hasExactTypes ? !given : fit.length < 2)) return fit;
        const fits = fit.map(
            (node) => (given ? this.fitOf(node, owner, given) : 0) + (isConst ? this.fitOfReceiver(node, owner) : 0),
        );
        const most = Math.max(...fits),
            all = fit.filter((_node, i) => fits[i] === most),
            known = hasExactTypes ? all.filter((node) => this.tellsTypes(node, given)) : all;
        const best = known.length ? known : all;
        if (hasExactTypes && most < (given.isSure ? FIT.SUBTYPE * count : 0)) return undefined;
        if (hasExactTypes && most <= FIT.UNKNOWN * count) return best;
        // In a library for several platforms, only one of them can have the overload with fewer parameters, if nothing
        // tells what a file sees.
        const isApart = hasExactTypes && !isVisible;
        const size = (node) => {
            const { params = [], arity } = evaluator.facts(node),
                isInList = arity?.[1] === null && countFor(node) !== params.length;
            return isInList ? 1000 - params.length : params.length; // To make a list of the last arguments comes last.
        };
        return best.filter(
            (node) => !best.some((other) => size(other) < size(node) && (other.path === node.path || !isApart)),
        );
    }

    /**
     * The members whose extensions are for these type arguments. A property comes from the extension that fits them
     * best.
     */
    fittingConditions(members, args) {
        const { evaluator } = this,
            { language } = evaluator.facts(members[0]).file;
        const fits = members.map((member) => {
            const home = evaluator.homeType(member),
                conditions = home
                    ? home.args
                    : evaluator.conditions(evaluator.index.node(member.id.slice(0, member.id.lastIndexOf("."))));
            return Math.min(
                ...(conditions?.map((type, i) => (type ? this.fit(type, args[i], language) : FIT.SAME)) ?? [
                    FIT.UNKNOWN,
                ]),
            );
        });
        const most = Math.max(...fits);
        return members.filter(
            (member, i) => fits[i] === most || (fits[i] > FIT.OTHER_OUTSIDE && FUNCTION_KINDS.has(member.kind)),
        );
    }

    /** A private method is not for a call in another class. */
    isSeen(node, given) {
        const { index } = this.evaluator,
            { isPrivate, file } = this.evaluator.facts(node);
        return (
            !isPrivate ||
            !given ||
            given.file === file ||
            index.parts(index.container(node)).some((part) => part?.path === given.file.path)
        );
    }

    /** Whether a function takes these arguments. Its default values can be at another definition of it. */
    accepts(node, count, given) {
        const takes = (one) => this.takes(this.evaluator.facts(one), count, given);
        return takes(node) || this.twins(node).some(takes);
    }

    takes(facts, count, given) {
        const size = facts?.params?.length ?? 0,
            [min, max] = facts?.arity ?? [size, size];
        return count >= min && (max === null || count <= max) && (!given?.labels || this.places(facts, given) !== null);
    }

    /** Whether a call names all type parameters of a function, or none and its arguments tell them. */
    acceptsTypes(node, count) {
        const { file, typeParams = [], params = [] } = this.evaluator.facts(node);
        if (!file.language.countsTypes || count === null) return true;
        return count === undefined
            ? typeParams.every((name) =>
                  params.some((param) => this.mentions(this.evaluator.evaluate(file, param), name)),
              )
            : typeParams.length === count;
    }

    /**
     * Whether a call can know the type parameters of a function. It can't when only parameters without an argument have
     * them.
     */
    tellsTypes(node, given) {
        const { file, typeParams = [], params = [], type, ...facts } = this.evaluator.facts(node),
            places = this.places({ ...facts, file, params }, given) ?? [];
        const has = (term, name) => this.mentions(this.evaluator.evaluate(file, term), name);
        return typeParams.every(
            (name) =>
                !params.some((param) => has(param, name)) ||
                has(type, name) ||
                places.some((i) => has(params[i], name)),
        );
    }

    mentions(type, name, depth = 0) {
        if (!type || depth > MAX_NESTING) return false;
        const { file, signature } = type,
            inside = signature
                ? [...signature.params, signature.result].map((term) => this.evaluator.evaluate(file, term))
                : (type.args ?? type.tuple ?? []);
        return type.param === name || inside.some((one) => this.mentions(one, name, depth + 1));
    }

    /** The position of the parameter that takes each argument, or null when the label of one fits nowhere. */
    places({ file, params = [], names, labels = params.map(() => "_") }, given) {
        const { evaluator } = this;
        // A function that is passed last can come after parameters that were left out.
        const placeOf = (arg, i) =>
            i === given.args.length - 1 && evaluator.evaluate(given.file, arg)?.signature ? params.length - 1 : i;
        if (!given.labels) return given.args.map(placeOf);
        if (names) {
            const places = given.labels.map((label, i) =>
                label === null ? placeOf(given.args[i], i) : names.indexOf(label),
            );
            return places.includes(-1) ? null : places;
        }
        const places = [],
            isRest = (i) => Boolean(labels[i]?.endsWith("..."));
        for (const label of given.labels) {
            const last = places.at(-1) ?? -1,
                isNext = (i) => i > last || (i === last && isRest(i));
            const at = labels.findIndex((own, i) =>
                label === TRAILING
                    ? i > last && evaluator.signaturesOf(evaluator.evaluate(file, params[i])).length > 0
                    : (i > last && own.replace("...", "") === label) || (label === "_" && i === last && isRest(i)),
            );
            const place = at < 0 && label === TRAILING ? labels.length - 1 : at;
            if (!isNext(place)) return null;
            places.push(place);
        }
        return places;
    }

    /**
     * The other definitions of the same function: a declaration in C, or in Kotlin the `expect` of an `actual` and what
     * a method overrides.
     */
    twins(node) {
        const { evaluator } = this;
        if (this.others.has(node)) return this.others.get(node);
        const { index } = evaluator,
            names = evaluator.facts(node)?.names,
            owner = names && index.container(node);
        const twins = names
            ? index.parts(node).filter((one) => one !== node && String(evaluator.facts(one)?.names) === String(names))
            : [];
        if (!node.declaration && index.file(node.path)?.language.headers) {
            const all = evaluator.sameNamed(node),
                bodies = all.filter((one) => !one.declaration);
            twins.push(
                ...all.filter(
                    (one) =>
                        one.declaration &&
                        index.includes(index.file(node.path), one.path) &&
                        this.withParametersOf(one, bodies).includes(node),
                ),
            );
        }
        if (owner)
            evaluator.inherited({ node: owner, isInstance: true, skipsOwn: true }, (type) => {
                twins.push(...this.withParametersOf(node, evaluator.membersOf(type, node.name)));
            });
        this.others.set(node, twins);
        return twins;
    }

    /** Whether a declaration is for one of the definitions. */
    declares(declaration, bodies) {
        return this.withParametersOf(declaration, bodies).length > 0;
    }

    /**
     * The functions with the same parameters as `node`. Types from outside can have several names, so they only matter
     * for a choice.
     */
    withParametersOf(node, functions) {
        if (!functions.length) return [];
        if (!this.sameness.has(node)) this.sameness.set(node, new Map());
        const known = this.sameness.get(node),
            found = functions.map((one) => this.evaluator.once(known, one, () => this.compare(node, one)));
        const least = found.filter((same) => same !== SAME.NO_SHAPE).length === 1 ? SAME.LIKELY : SAME.YES;
        return functions.filter((_one, i) => found[i] >= least);
    }

    /** Whether two functions have the same parameters, as one of `SAME`. */
    compare(node, one) {
        const { evaluator } = this,
            { file, params = [], labels, isConst } = evaluator.facts(node) ?? {},
            { choosesByTypes, countsTypes } = file?.language ?? {},
            other = evaluator.facts(one);
        const hasShape =
            (other?.params?.length ?? 0) === params.length &&
            String(other?.labels) === String(labels) &&
            other?.isConst === isConst;
        if (!hasShape || (countsTypes && evaluator.sizeOf(one) !== evaluator.sizeOf(node))) return SAME.NO_SHAPE;
        // Whether two types are the same does not depend on what a value of the one can be.
        const language = choosesByTypes && { ...file.language, hasExactTypes: false };
        let same = SAME.YES;
        for (let i = 0; choosesByTypes && !file.language.replacesByName && i < params.length; i++) {
            const a = evaluator.evaluate(other.file, other.params[i]),
                b = evaluator.evaluate(file, params[i]);
            if (a?.reference !== b?.reference) return SAME.NO;
            for (const fit of [this.fit(a, b, language), this.fit(b, a, language)]) {
                if (fit === FIT.OTHER_OUTSIDE) same = SAME.LIKELY;
                else if (fit !== FIT.SAME && fit !== FIT.UNKNOWN && fit !== FIT.INFERRED) return SAME.NO;
            }
        }
        return same;
    }

    /** 1 when the value that a method is called on fills its first parameter, as with `this User user` in C#. */
    receiverCount(node, owner) {
        return this.evaluator.facts(node)?.takesReceiver && (!owner || this.evaluator.home(node) === owner.node)
            ? 1
            : 0;
    }

    /** Whether a method adds a member to the type of a value from outside. */
    takesReceiver(method, { name, args }) {
        return (
            this.fit(
                this.evaluator.homeType(method),
                { isOutside: true, name, args },
                this.evaluator.facts(method).file.language,
            ) > FIT.UNKNOWN
        );
    }

    /**
     * What the repository adds to a type from outside, if a call surely means it. In Rust, traits from outside can add
     * the same name.
     */
    added(extension, given, count) {
        const { index } = this.evaluator,
            all = extension.overloads,
            [found, ...more] = this.fitting(all, { given }, count) ?? all;
        if (!index.file(found.path).language.replacesByName) return extension;
        const isOwn = index.named(found.name).some((one) => index.container(one)?.kind === "interface");
        const isSure =
            !more.length && (count === 0 || (given && this.fitOf(found, null, given) >= FIT.SUBTYPE * count));
        return isSure || (isOwn && more.length < 2) ? extension : null;
    }

    /** A method that can change its receiver is not for one that can't be changed, and comes first for others. */
    fitOfReceiver(node, owner) {
        const { isConst } = this.evaluator.facts(node);
        return Boolean(isConst) === Boolean(owner?.isConst) ? FIT.SAME : isConst ? FIT.SUBTYPE : FIT.OTHER;
    }

    /** How well the arguments of a call fit the parameters of a function. */
    fitOf(node, owner, given) {
        const { evaluator } = this,
            { file, params: all = [], arity, ...facts } = evaluator.facts(node),
            params = all.slice(this.receiverCount(node, owner)),
            last = params.length - 1;
        // The labels can be those of another definition of the function.
        const pairs = (this.places({ ...facts, file, params }, given) ?? []).map((place, i) => {
            const rest = arity?.[2] ?? last,
                isRest = arity?.[1] === null && place >= rest && (rest === last || i < given.args.length - 1);
            return {
                isRest,
                param: evaluator.substitute(evaluator.evaluate(file, params[isRest ? rest : place]), { owner }),
                value: evaluator.evaluate(given.file, given.args[i]),
            };
        });
        const { typeParams } = facts,
            fit = (param, value) => this.fit(param, value, file.language),
            inferred = new Map();
        /** A type parameter stands for the type of the argument that the others fit best, or for nothing known. */
        const typeFor = ({ param: name }) => {
            const values = pairs.filter(({ param }) => param?.param === name).map(({ value }) => value),
                least = (type) => Math.min(...values.map((value) => fit(type, value)));
            const best = values.reduce((one, other) => (least(other) > least(one) ? other : one));
            return least(best) === FIT.UNKNOWN ? null : best;
        };
        return pairs.reduce((sum, { isRest, param, value }) => {
            if (param?.reference && !typeParams?.includes(param.param) && !this.fitsReference(param, value))
                return sum + FIT.OTHER;
            const direct = fit(param, value);
            if (isRest && param?.args)
                return sum + Math.max(direct, fit(evaluator.instance(param.args[0]), value) - IN_LIST);
            if (direct !== FIT.INFERRED) return sum + direct;
            if (!inferred.has(param.param)) inferred.set(param.param, typeFor(param));
            const type = inferred.get(param.param);
            return sum + (type ? fit(type, value) + FIT.INFERRED - FIT.SAME : FIT.UNKNOWN);
        }, 0);
    }

    /**
     * How well a value fits a parameter, as one of `FIT` or close to it. Without the value of a parameter, how well
     * another one fits.
     */
    fit(param, value, language, depth = 0) {
        const { evaluator } = this,
            [type, given] = [param, value].map((of) => evaluator.unaliased(evaluator.held(of))),
            { takesNull, infersExactly } = language;
        if (
            !type ||
            !given ||
            given.isPassedOn ||
            (given.from && !given.isResult) ||
            (given.isOutside && !given.name) ||
            (type.isOutside && !type.name)
        )
            return FIT.UNKNOWN;
        if (!this.fitsShape(type, given)) return FIT.OTHER;
        const asConst = type.isConst && !type.isExact && !given.isConst ? AS_CONST : 0;
        if (type.param !== undefined) {
            const bound = type.bound ? this.fit(evaluator.instance(type.bound), given, language, depth) : FIT.SAME;
            return bound <= FIT.OTHER ? bound : infersExactly ? FIT.INFERRED : FIT.UNKNOWN - asConst;
        }
        if (Boolean(type.isNullable) !== Boolean(given.isNullable) && !takesNull?.(type)) {
            return given.isNullable
                ? FIT.NONE
                : this.fit({ ...type, isNullable: false }, given, language, depth) - AS_NULLABLE;
        }
        if (language.hasExactTypes && (type.signature || isFunction(value))) {
            if (this.isNoFunction(type.signature ? value : type, language)) return FIT.NONE;
            if (!given.signature) return FIT.UNKNOWN;
        }
        if (given.shorthand)
            return type.node && evaluator.memberOfClass({ ...type, isInstance: false }, given.shorthand)
                ? FIT.SAME
                : FIT.UNKNOWN;
        // A lambda only fits a function type, and one with as many parameters.
        const { params = [], least = params.length } = given.signature ?? {},
            asked = params.length ? evaluator.signaturesOf(type)[0]?.params.length : null;
        if (
            params.length &&
            (asked === undefined ? own(language.outsideTypes, type.name) : asked < least || asked > params.length)
        )
            return FIT.NONE;
        if (!(type.node || type.isOutside) || !(given.node || given.isOutside)) return FIT.UNKNOWN;
        const types = isSame(type, given) ? [given] : this.typesOf(given, language),
            steps = types.findIndex((one) => one && isSame(type, one)),
            found = types[steps];
        if (!found)
            return !ANY.has(type.name)
                ? this.fitOfOther(type, given, types, language)
                : language.hasExactTypes
                  ? FIT.SUBTYPE
                  : FIT.UNKNOWN - AS_ANYTHING;
        const worst =
            found.args && depth < MAX_NESTING
                ? Math.min(...(type.args ?? []).map((arg, i) => this.fit(arg, found.args[i], language, depth + 1)))
                : Infinity;
        if (worst <= FIT.OTHER) return worst;
        const isLess = found.args && !type.args ? WITHOUT_ARGS : asConst;
        return (steps ? nearer(steps) : FIT.SAME) - isLess;
    }

    /**
     * Whether a value surely can't be called, also not through the one method of its type or as a type that it belongs
     * to.
     */
    isNoFunction(value, { outsideTypes }) {
        const { evaluator } = this;
        if (
            !(value.shorthand || value.node || own(outsideTypes, value.name)) ||
            isFunction(value) ||
            evaluator.onlyMethod(value)
        )
            return false;
        return !evaluator.lineage(value).some((type) => evaluator.signaturesOf(type).length);
    }

    /**
     * The types that a value of this one belongs to, the nearest first, and null for each one whose parents are not
     * known.
     */
    typesOf(of, { outsideTypes }) {
        return this.evaluator
            .lineage(of)
            .flatMap((type) =>
                type.node || type.isPassedOn
                    ? type.node
                        ? type
                        : null
                    : [type, ...(own(outsideTypes, type.name)?.map((name) => ({ ...type, name })) ?? [null])],
            );
    }

    /**
     * How well a value fits a type that it doesn't belong to, as far as known. `types` are those that it belongs to.
     */
    fitOfOther(type, given, types, language) {
        const { outsideTypes, hasExactTypes, converts, takesNull } = language,
            parentsOf = ({ name }) => own(outsideTypes, name),
            isOpen = types.includes(null);
        if (hasExactTypes) {
            // Both are numbers.
            if (given.isConstant && parentsOf(type)?.includes(parentsOf(given)[0])) return FIT.OTHER_OUTSIDE;
            // The value can have a more special type than its declaration says, after a test for it.
            const canBe =
                isOpen ||
                ANY.has(given.name) ||
                this.typesOf(type, language).some((one) => (one ? isSame(given, one) : type.isOutside));
            return canBe ? FIT.UNKNOWN : FIT.NONE;
        }
        if (type.isOutside && given.isOutside)
            return parentsOf(type) && parentsOf(given)
                ? FIT.NONE
                : takesNull && !takesNull(type)
                  ? FIT.OTHER
                  : FIT.OTHER_OUTSIDE;
        // An outside type can have an interface of the repository, and a class of the repository can convert to a
        // `list<User>`.
        const canBe = type.node
            ? given.isOutside && (type.node.kind === "interface" || given.args)
            : isOpen || (converts && type.args && !this.evaluator.hasParameter(type));
        return canBe ? FIT.UNKNOWN : FIT.OTHER;
    }

    /** A place in memory does not go to `T&&`, and a new value does not go to `T&`. */
    fitsReference(type, given) {
        return given?.reference === "&"
            ? type.reference !== "&&"
            : type.reference !== "&" || type.isConst || !given?.isExact;
    }

    /** A pointer is no value, and what can't be changed only goes to a copy or where nothing changes it. */
    fitsShape(type, given) {
        const isKnown = (type.node || type.name) && (given.node || given.name) && !(given.pointers < 0);
        if (isKnown && (type.pointers || 0) !== (given.pointers || 0))
            return type.node ? !given.node : type.name !== given.name;
        return !isKnown || !given.isConst || type.isConst || Boolean(type.isExact);
    }
}
