local util = require("lib.util")

function boot_app(id)
    -- decoy_format(id) must never link
    return util.format_id(id)
end
