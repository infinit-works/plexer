<?php
namespace App;
#[\Attribute]
class Route {
    public function __construct(public string $path) {}
}
interface CacheDriver {
    public function put(string $k): bool;
}
trait MetricsTrait {
    public function recordMetric(string $name): void {}
}
