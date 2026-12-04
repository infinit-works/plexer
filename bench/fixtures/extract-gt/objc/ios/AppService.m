#import "BaseService.m"

@interface AppService : BaseService
- (void)start;
@end

@implementation AppService
- (void)start {
    // decoyRun must never link
    [self boot];
}
@end
