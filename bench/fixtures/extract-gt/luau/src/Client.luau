local Client = {}
Client.__index = Client
function Client.new()
    return setmetatable({}, Client)
end
function Client:withTag(tag: string)
    return self
end
function Client:send(msg: string): boolean
    return #msg > 0
end
return Client
