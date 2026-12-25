#import "CVModel.h"
#import <TargetConditionals.h>
#import <onnxruntime-objc/onnxruntime.h>
#import <onnxruntime-objc/ort_coreml_execution_provider.h>

static void ModelError(NSError **error, NSString *message) {
    if (error) *error = [NSError errorWithDomain:@"CubeVision.Inference" code:1
                                       userInfo:@{NSLocalizedDescriptionKey: message}];
}

@implementation CVCubeTensor {
    // ORT's tensorData view does not own the underlying storage.
    ORTValue *_owner;
}

- (instancetype)initWithValue:(ORTValue *)value error:(NSError **)error {
    self = [super init];
    if (!self) return nil;
    ORTTensorTypeAndShapeInfo *info = [value tensorTypeAndShapeInfoWithError:error];
    if (!info) return nil;
    if (info.elementType != ORTTensorElementDataTypeFloat) {
        ModelError(error, @"The cube model returned a non-float output.");
        return nil;
    }
    _data = [value tensorDataWithError:error];
    if (!_data) return nil;
    _dims = info.shape;
    _owner = value;
    return self;
}
@end

@implementation CVCubeModel {
    ORTSession *_session;
    NSMutableData *_buffer;
    NSDictionary<NSString *, ORTValue *> *_inputs;
    NSString *_outputName;
    NSSet<NSString *> *_outputNames;
    NSString *_backendDescription;
}

- (instancetype)initWithModelPath:(NSString *)path edge:(NSInteger)edge coreML:(BOOL)coreML error:(NSError **)error {
    self = [super init];
    if (!self) return nil;
    ORTEnv *environment = [[ORTEnv alloc] initWithLoggingLevel:ORTLoggingLevelError error:error];
    ORTSessionOptions *options = [[ORTSessionOptions alloc] initWithError:error];
    if (!environment || !options) return nil;
    if (![options setIntraOpNumThreads:3 error:error] ||
        ![options setGraphOptimizationLevel:ORTGraphOptimizationLevelAll error:error]) return nil;
#if TARGET_OS_SIMULATOR
    // The simulator's Core ML EP is not the phone's ANE/GPU path and can make
    // CI slow or nondeterministic; exercise the CPU fallback there.
    coreML = NO;
#endif
    if (coreML) {
        if (!ORTIsCoreMLExecutionProviderAvailable()) {
            ModelError(error, @"This runtime does not provide Core ML.");
            return nil;
        }
        // Version the cache directory: ORT's CoreML cache key does not hash
        // the model weights, so a new app version must not reuse old compiled
        // graphs if a checkpoint changes.
        NSString *cacheRoot = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES).firstObject ?: NSTemporaryDirectory();
        NSString *version = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"dev";
        NSString *cache = [cacheRoot stringByAppendingPathComponent:
            [NSString stringWithFormat:@"CoreMLCache-%@-%ld", version, (long)edge]];
        [[NSFileManager defaultManager] createDirectoryAtPath:cache withIntermediateDirectories:YES attributes:nil error:nil];
        if (![options appendCoreMLExecutionProviderWithOptionsV2:@{
            @"ModelFormat": @"MLProgram",
            @"MLComputeUnits": @"All",
            @"RequireStaticInputShapes": @"1",
            @"ModelCacheDirectory": cache,
        } error:error]) return nil;
    }
    _session = [[ORTSession alloc] initWithEnv:environment modelPath:path sessionOptions:options error:error];
    if (!_session) return nil;
    NSArray<NSString *> *inputs = [_session inputNamesWithError:error];
    if (!inputs) return nil;
    NSArray<NSString *> *outputs = [_session outputNamesWithError:error];
    if (!outputs) return nil;
    if (inputs.count != 1 || outputs.count != 1) {
        ModelError(error, @"The cube checkpoint does not match the expected model interface.");
        return nil;
    }
    _outputName = outputs.firstObject;
    _outputNames = [NSSet setWithObject:_outputName];
    _buffer = [NSMutableData dataWithLength:3 * edge * edge * sizeof(float)];
    ORTValue *input = [[ORTValue alloc] initWithTensorData:_buffer elementType:ORTTensorElementDataTypeFloat
                                                   shape:@[@1, @3, @(edge), @(edge)] error:error];
    if (!input) return nil;
    _inputs = @{inputs.firstObject: input};
    // Compile/warm the chosen provider before starting capture.
    if (![self predict:error]) return nil;
    _backendDescription = coreML ? @"Core ML EP" : @"CPU";
    return self;
}

- (NSString *)backendDescription { return _backendDescription; }

- (CVCubeTensor *)predict:(NSError **)error {
    NSDictionary<NSString *, ORTValue *> *results = [_session runWithInputs:_inputs outputNames:_outputNames
                                                                  runOptions:nil error:error];
    if (!results) return nil;
    ORTValue *value = results[_outputName];
    if (!value) {
        ModelError(error, @"The cube model returned no output.");
        return nil;
    }
    return [[CVCubeTensor alloc] initWithValue:value error:error];
}

- (CVCubeTensor *)runWithBytes:(const void *)bytes count:(NSUInteger)count error:(NSError **)error {
    if (count != _buffer.length) {
        ModelError(error, @"Wrong cube model input tensor size.");
        return nil;
    }
    memcpy(_buffer.mutableBytes, bytes, count);
    return [self predict:error];
}
@end
