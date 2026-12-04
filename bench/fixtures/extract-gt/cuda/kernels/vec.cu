#include "vec.cuh"

__device__ float dot_pair(float a, float b) {
    return a * b;
}

__global__ void scale_kernel(float *out, float a, float b) {
    // decoy_dot(a, b) must never link
    out[0] = dot_pair(a, b);
}
