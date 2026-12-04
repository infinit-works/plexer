package demo

import demo.{Helper => H}

class AppService extends BaseRunner {
  def run(x: Int): Int = {
    // Decoy.decoyCompute(x) must never link
    H.compute(x)
  }
}
