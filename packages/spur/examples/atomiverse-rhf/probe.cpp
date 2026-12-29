// Independent, out-of-tree client of the public C++ API. Wall time is
// collected by the parent process. CPU samples are only used for discovery.
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <signal.h>
#include <sys/time.h>
#include <ucontext.h>

#include "atomiverse/cpu/scf/rhf.h"

namespace {
volatile sig_atomic_t count = 0;
uintptr_t samples[1000000];

void sample(int, siginfo_t *, void *ptr) {
    const auto *uc = static_cast<ucontext_t *>(ptr);
    const auto i = count;
    if (i >= 1000000) return;
#if defined(__x86_64__)
    samples[i] = uc->uc_mcontext.gregs[REG_RIP];
#elif defined(__aarch64__)
    samples[i] = uc->uc_mcontext.pc;
#else
#error The demo sampler supports Linux x86-64 and AArch64
#endif
    count = i + 1;
}
} // namespace

int main(int argc, char **argv) {
    using namespace ATV;
    if (argc == 2) {
        struct sigaction sa {};
        sa.sa_sigaction = sample;
        sa.sa_flags = SA_SIGINFO | SA_RESTART;
        const itimerval timer{{0, 1000}, {0, 1000}};
        if (sigaction(SIGPROF, &sa, nullptr) || setitimer(ITIMER_PROF, &timer, nullptr)) return 3;
    }

    int n;
    std::cout << std::setprecision(17);
    while (std::cin >> n) {
        cpu::Frame frame(n);
        frame.box = cpu::Box::cubic(50.0);
        for (int i = 0; i < n; ++i) {
            int z;
            double x, y, zc;
            if (!(std::cin >> z >> x >> y >> zc)) return 4;
            frame.span(kAtom_atomic_number)[i] = z;
            frame.span(kAtom_mass)[i] = z == 1 ? 1.008 : z == 6 ? 12.011 : 15.999;
            frame.span(kAtom_x)[i] = x;
            frame.span(kAtom_y)[i] = y;
            frame.span(kAtom_z)[i] = zc;
        }
        cpu::scf::RHF rhf{cpu::scf::BasisSet::STO3G, 0, 1e-10, 200};
        const auto result = rhf.forces(frame);
        if (!rhf.converged() || result.forces.size() != 3U * n) return 5;
        std::cout << "RHF " << rhf.iterations() << " " << rhf.energy() << " " << result.energy;
        for (const auto f : result.forces) std::cout << " " << f;
        std::cout << std::endl;
    }
    if (argc == 2) {
        const itimerval off{};
        setitimer(ITIMER_PROF, &off, nullptr);
        std::ofstream log(argv[1]);
        for (int i = 0; i < count; ++i) log << std::hex << samples[i] << "\n";
    }
    return std::cin.eof() ? 0 : 6;
}
