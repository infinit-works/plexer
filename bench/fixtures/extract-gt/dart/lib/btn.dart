import './base.dart';

class ActionButton extends BaseWidget implements Clickable {
  void _internalPrep() {}

  void render() {
    // DecoyWidget().render() must never link
    _internalPrep();
  }

  void onTap() {
    render();
  }
}
