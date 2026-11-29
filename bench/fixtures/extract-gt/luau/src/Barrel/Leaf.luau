local Leaf = {}
export type Box<T> = { value: T }
function Leaf.unwrap(box)
    return box.value
end
function Leaf.formatTag(s: string): string
    return s
end
return Leaf
