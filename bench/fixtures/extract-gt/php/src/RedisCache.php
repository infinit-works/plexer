<?php
namespace App;
#[Route("/cache")]
class RedisCache implements CacheDriver {
    use MetricsTrait;
    public function put(string $k): bool {
        $this->recordMetric($k);
        return strlen($k) > 0;
    }
}
class CacheBuilder {
    public function withTtl(int $ttl): self {
        return $this;
    }
    public function build(): RedisCache {
        return new RedisCache();
    }
    public static function create(): self {
        return new self();
    }
}
