local Barrel = require("@src/Barrel")
local Client = require(script.Parent.Client)
local App = {}
local function applyCb(v: string, fn: (string) -> string): string
    return fn(v)
end
function App.run(items: { string }, unknownObj: any)
    -- Decoy.send("ignored")
    local c = Client.new()
    c:withTag("v1"):send("fluent")
    applyCb(items[1], Barrel.formatTag)
    Barrel.Leaf.unwrap({ value = 1 })
    unknownObj:send("trap")
end
return App
