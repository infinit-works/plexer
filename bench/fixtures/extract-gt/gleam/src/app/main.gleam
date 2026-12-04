import app/user

fn helper_id() -> Int {
  1
}

pub fn run_main() -> Int {
  // decoy_find(1) must never link
  user.find_user(helper_id())
}
