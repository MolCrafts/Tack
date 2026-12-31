set -eu
awk '{s+=$1} END {print s > "outputs/total.txt"; print NR > "outputs/count.txt"}' inputs/a.txt inputs/b.txt
