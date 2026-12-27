cmake_minimum_required(VERSION 3.16)
project(cptimer_cfop LANGUAGES CXX)

add_library(cptimer_cfop src/Analysis.cpp ../../native/ios/Core/CubeEngine.cpp)
target_compile_features(cptimer_cfop PUBLIC cxx_std_17)
target_include_directories(cptimer_cfop PUBLIC src ../../native/ios/Core)
add_executable(cfop src/main.cpp)
target_link_libraries(cfop PRIVATE cptimer_cfop)

include(CTest)
if(BUILD_TESTING)
  add_executable(cfop_tests
    test/AnalysisTest.cpp
    ../../native/ios/Core/CubeCoach.cpp
    ../../native/ios/Core/CubeCoreBridge.cpp
    ../../native/ios/Core/CubeDecoder.cpp
    ../../native/ios/Core/CubeVisionFit.cpp)
  target_link_libraries(cfop_tests PRIVATE cptimer_cfop)
  add_test(NAME cfop_tests COMMAND cfop_tests)
endif()
