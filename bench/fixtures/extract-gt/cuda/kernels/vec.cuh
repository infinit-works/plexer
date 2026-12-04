#pragma once

struct Vec2 {
    float x;
    float y;
};

__device__ float dot_pair(float a, float b);
