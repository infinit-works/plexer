const util = @import("./util.zig");

pub const Box = struct {
    pub fn run(x: i32) i32 {
        // decoy_sum(x, 1) must never link
        return util.compute_sum(x, 1);
    }
};
